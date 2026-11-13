import { nobleCrypto } from '@kokuin/crypto'
import * as Mls from '@kumiai/mls'
import { forkEventID, PeerRemovedError } from '@kumiai/rpc'
import { decode, mlsMessageDecoder, wireformats } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import { sameStoredValue } from '../src/memory-incarnation-stores.js'
import { createLedgerEntrySlot } from '../src/mls.js'
import { DisplacedGroupHandleError } from '../src/persistence-errors.js'
import type { OwnershipContextPort } from '../src/persistence-types.js'
import * as Recovery from '../src/recovery.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import type { RecoveryCommands } from '../src/registry/source-recovery-commands.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import {
  capturedRecord,
  createCapturedFormerMember,
  createForkRecoveryRealFixture,
} from './fixtures/captured-recovery.js'
import { copyEntryReads } from './fixtures/entry-reads.js'
import {
  createAsyncLocalOwnershipContext,
  createRetainingOwnershipContext,
} from './fixtures/ownership-context.js'
import { loadLifecyclePipelineFixture } from './fixtures/real-group.js'
import { createRegistryFixture, registryFixtureRemoveMetadata } from './fixtures/registry.js'
import { flushReady } from './fixtures/source-executor.js'

async function fixture(ownership: 'supplied' | 'absent' | OwnershipContextPort = 'absent') {
  const s = await createCapturedFormerMember(true)
  const group = s.requester.handle
  const key = { groupID: group.groupID, incarnation: 1 }
  const f = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID: key.groupID,
    identity: s.requester.identity,
    backgroundMaintenance: 'gated',
    ownershipContext:
      typeof ownership === 'object'
        ? ownership
        : ownership === 'supplied'
          ? createAsyncLocalOwnershipContext()
          : undefined,
  })
  await f.installRows({
    key,
    trust: s.trust,
    state: {
      ...key,
      version: 1,
      deleted: false,
      terminal: false,
      epoch: Number(group.epoch),
      epochAuthenticator: group.state.keySchedule.epochAuthenticator,
      state: Mls.encodeClientState(group.state),
      credential: group.credential,
      ledger: group.ledgerTokens,
      senderHWM: 0,
    },
  })
  const registered = entryCapability(f.device.groups)
  if (registered === null) throw new Error('Missing entry')
  const entry = registered
  let renew: Recovery.RecoveryBinding | undefined
  const open = () =>
    createRegistryGroupMLS({
      registry: f.registry,
      key,
      recovery: {
        ...f.environment,
        recoveryBinding: async (request) => (await renew?.(request)) ?? null,
      },
      identity: f.identity,
      entrySlot: createLedgerEntrySlot(),
      target: { targetID: 'hub', topicID: 'commits' },
    })
  const mls = await open()
  async function remove() {
    const mutationID = crypto.randomUUID()
    await entry.run(
      { groupID: key.groupID, mutationID },
      async (reads, closing) => {
        const state = await reads.state(1)
        if (state === null || state.deleted) throw new Error('Missing source')
        const terminal = { ...state, version: state.version + 1, terminal: true }
        return await closing.freeze({
          source: key,
          reason: 'terminal',
          prepared: { expected: await reads.lifetime(), value: terminal },
          domain: { states: [terminal], lifetime: null },
        })
      },
      async (stores, state) => {
        await stores.incarnation(1).state.save(state)
      },
    )
  }
  async function capture() {
    const held = await mls.createRecoveryRequest({ requestID: 'owned-recovery' })
    const sealed = await Mls.sealCapturedGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(held.request),
      captureHead: null,
    })
    return { ...held, sealed }
  }
  return {
    f,
    key,
    entry,
    mls,
    remove,
    capture,
    open,
    group,
    responder: s.responder,
    async renewedBinding() {
      const lifecycle = await loadLifecyclePipelineFixture()
      const now = Math.floor(Date.now() / 1000)
      return await lifecycle.timedBinding({ identity: f.identity, iat: now, exp: now + 1000 })
    },
    renew: (fn: NonNullable<typeof renew>) => {
      renew = fn
    },
  }
}

for (const pause of ['suite', 'extract'] as const) {
  test(`recovery derivation owns nested HKDF continuations (${pause})`, async () => {
    const s = await fixture()
    const entered = deferred<void>()
    const release = deferred<void>()
    let work: Promise<unknown> | undefined
    let removal: Promise<void> | undefined
    const expand = vi.fn()
    let extractOwned = false
    s.f.environment.options.cryptoProvider = {
      async getCiphersuiteImpl(id) {
        const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
        if (pause === 'suite') {
          entered.resolve()
          await release.promise
        }
        return {
          ...suite,
          kdf: {
            ...suite.kdf,
            async extract(...args) {
              try {
                s.entry.assertRoot()
              } catch {
                extractOwned = true
              }
              entered.resolve()
              await release.promise
              return suite.kdf.extract(...args)
            },
            async expand(...args) {
              expand()
              return suite.kdf.expand(...args)
            },
          },
        }
      },
    }
    try {
      work = Promise.resolve(s.mls.exportRecoverySecret())
      await entered.promise
      let removed = false
      removal = s.remove().then(() => {
        removed = true
      })
      await flushReady()
      expect(removed, 'removal must wait for the entire derivation').toBe(false)
      release.resolve()
      expect(await work).toHaveLength(32)
      await removal
      expect(expand).toHaveBeenCalledOnce()
      expect(extractOwned, 'HKDF runs under G').toBe(true)
    } finally {
      release.resolve()
      await Promise.allSettled([work, removal])
      await s.f.close()
    }
  })
}

test('recovery derivation revokes before the next HKDF continuation', async () => {
  const s = await fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const expand = vi.fn()
  let work: Promise<unknown> | undefined
  s.f.environment.options.cryptoProvider = {
    async getCiphersuiteImpl(id) {
      const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
      return {
        ...suite,
        kdf: {
          ...suite.kdf,
          async extract(...args) {
            entered.resolve()
            await release.promise
            return suite.kdf.extract(...args)
          },
          async expand(...args) {
            expand()
            return suite.kdf.expand(...args)
          },
        },
      }
    },
  }
  try {
    work = Promise.resolve(s.mls.exportRecoverySecret()).catch((error: unknown) => error)
    await entered.promise
    registrySourceExecutor(s.f.registry).control.invalidate(s.key, new PeerRemovedError())
    release.resolve()
    expect(await work).toBeInstanceOf(PeerRemovedError)
    expect(expand, 'revoked extract cannot invoke expand').not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await work
    await s.f.close()
  }
})

test('a replayed renewal under an unchanged source is never installed', async () => {
  const retained = createRetainingOwnershipContext()
  const s = await fixture(retained.port)
  const memory = vi.spyOn(Recovery, 'recoveryBindingMemory')
  const join = vi.spyOn(Mls, 'joinGroupExternal')
  try {
    const held = await s.mls.createRecoveryRequest({ requestID: 'legacy-renewal' })
    const sealed = await Mls.sealGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(held.request),
    })
    const first = await s.mls.applyRecovery({
      sealed,
      requestID: 'legacy-renewal',
      requestKey: held.requestKey,
    })
    if (first === null || 'renewalRequired' in first) throw new Error('Missing legacy candidate')
    first.markBindingUnusable()
    const renew = vi.fn(async () => null)
    s.renew(renew)
    await s.mls.applyRecovery({ sealed, requestID: 'legacy-renewal', requestKey: held.requestKey })
    const replay = retained.retained('RecoveryBindingRenewal') as {
      request: Recovery.RecoveryBindingRequest
    }
    const ownRequest = replay.request
    // Retained errors cross the host boundary and have publicly replaceable accessors.
    Object.defineProperty(replay, 'request', {
      get: () => ({ ...ownRequest, controllerID: 'another-controller' }),
    })
    const source = await s.f.registry.recoverySource(s.key.groupID)
    const binding = source.trust.binding
    if (binding === null) throw new Error('Missing binding')
    const second = await s.mls.createRecoveryRequest({ requestID: 'second-renewal' })
    const secondSealed = await Mls.sealGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(second.request),
    })
    const apply = () =>
      s.mls.applyRecovery({
        sealed: secondSealed,
        requestID: 'second-renewal',
        requestKey: second.requestKey,
      })
    const renewed = await s.renewedBinding()
    let answer: Mls.ControllerBinding | null = null
    const callback = vi.fn(async (_request: Recovery.RecoveryBindingRequest) => answer)
    s.renew(callback)

    // Calibrate this host seam against the actual outer submit catch.
    retained.throwOnNextRun(replay)
    await apply().catch(() => {})
    expect(callback, 'retained renewal reaches submit catch').toHaveBeenCalledOnce()
    expect(callback.mock.calls[0]).toEqual([(replay as { request: unknown }).request])
    expect((replay as { request: unknown }).request).not.toEqual({
      groupID: source.key.groupID,
      controllerID: binding.id,
      current: binding,
    })
    expect(await s.f.registry.recoverySource(s.key.groupID)).toEqual(source)
    callback.mockClear()
    answer = renewed
    join.mockClear()
    const installed: Array<Mls.ControllerBinding | undefined> = []
    const memories = [
      ...new Set(
        memory.mock.results.flatMap((result) => (result.type === 'return' ? [result.value] : [])),
      ),
    ]
    for (const state of memories) {
      let value = state.binding
      Object.defineProperty(state, 'binding', {
        configurable: true,
        get: () => value,
        set: (next: Mls.ControllerBinding | undefined) => {
          installed.push(next)
          value = next
        },
      })
    }
    retained.throwOnNextRun(replay)
    const result = await apply().catch((error: unknown) => error)
    expect
      .soft(
        installed.some((binding) => sameStoredValue(binding, renewed)),
        'recovery memory never installs a foreign answer',
      )
      .toBe(false)
    expect
      .soft(
        join.mock.calls.some(([params]) => sameStoredValue(params.controller, renewed)),
        'recovery join never consumes the foreign answer',
      )
      .toBe(false)
    expect.soft(result).toBeInstanceOf(DisplacedGroupHandleError)
    expect(result).toMatchObject({ message: 'Recovery binding renewal answered another request' })
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})

test("matching renewal completes and the callback saw the run's own request", async () => {
  const retained = createRetainingOwnershipContext()
  const s = await fixture(retained.port)
  try {
    const held = await s.mls.createRecoveryRequest({ requestID: 'matching-renewal' })
    const sealed = await Mls.sealGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(held.request),
    })
    const apply = () =>
      s.mls.applyRecovery({ sealed, requestID: 'matching-renewal', requestKey: held.requestKey })
    const pending = await apply()
    if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    pending.markBindingUnusable()
    const renewed = await s.renewedBinding()
    const callback = vi.fn(async (_request: Recovery.RecoveryBindingRequest) => renewed)
    s.renew(callback)
    await expect(apply()).resolves.toMatchObject({ epoch: Number(s.responder.handle.epoch) + 1 })
    const renewal = retained.retained('RecoveryBindingRenewal') as { request: unknown }
    const source = await s.f.registry.recoverySource(s.key.groupID)
    expect(callback).toHaveBeenCalledExactlyOnceWith({
      groupID: s.key.groupID,
      controllerID: source.trust.binding?.id,
      current: source.trust.binding,
    })
    expect(callback.mock.calls[0]).toEqual([renewal.request])
  } finally {
    await s.f.close()
  }
})

test('binding renewal releases ownership and requires fresh admission', async () => {
  const s = await fixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  let work: Promise<unknown> | undefined
  let callbackOutside = false
  try {
    const held = await s.capture()
    const pending = await s.mls.capturedRecovery?.applyRecovery(
      held.sealed,
      'owned-recovery',
      held.requestKey,
    )
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    pending.markBindingUnusable()
    s.renew(async () => {
      try {
        s.entry.assertRoot()
        callbackOutside = true
      } catch {}
      entered.resolve()
      await release.promise
      return null
    })
    work = s.mls.capturedRecovery
      ?.applyRecovery(held.sealed, 'owned-recovery', held.requestKey)
      .catch((error: unknown) => error)
    await entered.promise
    expect(callbackOutside, 'renewal runs outside G').toBe(true)
    await s.remove()
    const join = vi.spyOn(Mls, 'joinGroupExternal')
    try {
      release.resolve()
      expect(await work, 'removed source cannot resume a renewal').toBeInstanceOf(PeerRemovedError)
      expect(join).not.toHaveBeenCalled()
    } finally {
      join.mockRestore()
    }
  } finally {
    release.resolve()
    await work
    await s.f.close()
  }
})

test('unreadable source state permits only admitted retained-trust recovery', async () => {
  const s = await fixture()
  const sourceStateReads = vi.fn()
  const nativeRead = s.entry.read.bind(s.entry)
  const read = vi.spyOn(s.entry, 'read').mockImplementation((groupID, fn) =>
    nativeRead(groupID, (reads) =>
      fn(
        copyEntryReads(reads, {
          state: async (incarnation) => {
            sourceStateReads()
            return await reads.state(incarnation)
          },
        }),
      ),
    ),
  )
  try {
    const held = await s.capture()
    const live = await s.mls.capturedRecovery?.applyRecovery(
      held.sealed,
      'owned-recovery',
      held.requestKey,
    )
    if (live == null || 'renewalRequired' in live) throw new Error('Missing candidate')
    const bytes = live.serialize()
    await s.entry.read(s.key.groupID, (reads) => reads.state(1))
    expect(sourceStateReads, 'calibrate the actual entry-bound source reader').toHaveBeenCalled()
    await s.f.corruptState(s.key)
    const port = await s.open()
    sourceStateReads.mockClear()
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      expect(await port.exportRecoverySecret()).toHaveLength(32)
      expect(await port.createRecoveryRequest({ requestID: 'damaged' })).toHaveProperty(
        'requestKey',
      )
      const restoration = await port.capturedRecovery?.restoreRecovery(bytes, held.requestKey).then(
        (candidate) => candidate.serialize(),
        (error: unknown) => error,
      )
      expect(
        restoration,
        'non-terminal retained trust admits candidate restoration',
      ).toBeInstanceOf(Uint8Array)
      expect(restore, 'calibrate the actual candidate restoration').toHaveBeenCalled()
      expect(s.f.restores(), 'recovery never restores source state').toBe(0)
      expect(sourceStateReads, 'recovery never reads source private state').not.toHaveBeenCalled()
    } finally {
      restore.mockRestore()
    }
  } finally {
    read.mockRestore()
    await s.f.close()
  }
})

for (const damage of [
  'terminal',
  'terminal metadata',
  'metadata',
  'unreadable metadata',
  'missing trust',
] as const) {
  test(`terminal or unreadable admission metadata refuses recovery (${damage})`, async () => {
    const s = await fixture()
    try {
      await s.mls.exportRecoverySecret()
      const held = await s.capture()
      const pending = await s.mls.capturedRecovery?.applyRecovery(
        held.sealed,
        'owned-recovery',
        held.requestKey,
      )
      if (pending == null || 'renewalRequired' in pending)
        throw new Error('Missing calibrated candidate')
      const candidate = pending.serialize()
      if (damage === 'terminal') await s.remove()
      else if (damage === 'terminal metadata')
        await s.f.mutateMetadata(s.key, (row) => ({ ...(row as object), terminal: true }))
      else if (damage === 'metadata') await registryFixtureRemoveMetadata(s.f, s.key)
      else if (damage === 'unreadable metadata')
        await s.f.mutateMetadata(s.key, () => ({ damaged: true }))
      else await s.f.removeTrust(s.key.groupID)
      const sign = vi.spyOn(s.f.identity, 'signToken')
      const suite = vi.spyOn(Mls.nobleCryptoProvider, 'getCiphersuiteImpl')
      const restore = vi.spyOn(Mls, 'restoreGroup')
      try {
        await expect(s.mls.exportRecoverySecret()).rejects.toThrow()
        await expect(s.mls.createRecoveryRequest({ requestID: 'refused' })).rejects.toThrow()
        await expect(
          s.mls.capturedRecovery?.restoreRecovery(candidate, held.requestKey),
        ).rejects.toThrow()
        await expect(
          s.mls.capturedRecovery?.inspectCapture({
            sealed: held.sealed,
            requestID: 'owned-recovery',
            requestKey: held.requestKey,
            epochFloor: null,
          }),
        ).rejects.toThrow()
        await expect(
          s.mls.openRecoveryVerdict({
            sealed: held.sealed,
            requestID: 'owned-recovery',
            requestKey: held.requestKey,
          }),
        ).rejects.toThrow()
        expect(restore).not.toHaveBeenCalled()
        expect(sign).not.toHaveBeenCalled()
        expect(suite).not.toHaveBeenCalled()
        expect(s.f.restores()).toBe(0)
      } finally {
        sign.mockRestore()
        suite.mockRestore()
        restore.mockRestore()
      }
    } finally {
      await s.f.close()
    }
  })
}

test('public verification survives terminal without granting authority', async () => {
  const s = await fixture()
  try {
    const held = await s.capture()
    const binding = {
      groupID: s.key.groupID,
      requestID: 'owned-recovery',
      position: 'p',
      commitDigest: 'd',
    }
    const signature = await s.mls.signRecoveryConfirmation(binding)
    expect(
      await s.mls.capturedRecovery?.inspectCapture({
        ...held,
        requestID: 'owned-recovery',
        epochFloor: null,
      }),
    ).not.toBeNull()
    const info = decode(
      mlsMessageDecoder,
      (await Mls.exportGroupInfo({ group: s.responder.handle })).groupInfo,
    )
    if (info?.wireformat !== wireformats.mls_group_info) throw new Error('Missing public GroupInfo')
    const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(
      s.responder.handle.context.cipherSuite.id,
    )
    expect(await Mls.verifyRecoveryPublicGroupInfo(info, suite)).toBe(true)
    expect(await s.mls.verifyRecoveryConfirmation(binding, signature, s.f.identity.id)).toBe(true)
    await s.remove()
    const read = vi.spyOn(s.entry, 'read')
    expect(
      await Mls.verifyRecoveryPublicGroupInfo(info, suite),
      'public GroupInfo verification survives terminal',
    ).toBe(true)
    expect(await s.mls.verifyRecoveryRequest(held.request)).toMatchObject({
      groupID: s.key.groupID,
    })
    expect(await s.mls.verifyRecoveryConfirmation(binding, signature, s.f.identity.id)).toBe(true)
    expect(read, 'public verification obtains no source admission').not.toHaveBeenCalled()
    read.mockRestore()
    await expect(s.mls.sealGroupInfo(held.request, null)).rejects.toThrow()
    await expect(s.mls.createRecoveryRequest({ requestID: 'after-terminal' })).rejects.toThrow()
    await expect(s.mls.exportRecoverySecret()).rejects.toThrow()
  } finally {
    await s.f.close()
  }
})

test('candidate facades cache encrypted serialization and re-enter candidate crypto', async () => {
  const s = await fixture()
  const codec = await import('../src/recovery-codec.js')
  const encode = vi.spyOn(codec, 'encodeCapturedRecoveryCandidate')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  try {
    const held = await s.capture()
    const pending = await s.mls.capturedRecovery?.applyRecovery(
      held.sealed,
      'owned-recovery',
      held.requestKey,
    )
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    expect(restore).toHaveBeenCalled()
    encode.mockClear()
    restore.mockClear()
    expect(pending.serialize()).toEqual(pending.serialize())
    expect(
      encode,
      'serialization outside G returns only its cached envelope',
    ).not.toHaveBeenCalled()
    const first = await pending
      .confirmationKey({ position: 'position', commitDigest: 'digest' })
      .catch((error: unknown) => error)
    expect(first, 'a fresh candidate continuation derives successfully').toBeInstanceOf(Uint8Array)
    expect(await pending.confirmationKey({ position: 'position', commitDigest: 'digest' })).toEqual(
      first,
    )
    expect(
      restore,
      'candidate crypto restores privately on each fresh command',
    ).toHaveBeenCalledTimes(2)
    await s.remove()
    restore.mockClear()
    encode.mockClear()
    expect(() => pending.serialize()).toThrow()
    await expect(
      pending.confirmationKey({ position: 'position', commitDigest: 'digest' }),
    ).rejects.toThrow()
    expect(restore).not.toHaveBeenCalled()
    expect(encode).not.toHaveBeenCalled()
  } finally {
    encode.mockRestore()
    restore.mockRestore()
    await s.f.close()
  }
})

test('legacy recovery delegates cannot return private candidates', async () => {
  const s = await fixture()
  try {
    const held = await s.mls.createRecoveryRequest({ requestID: 'legacy' })
    const sealed = await Mls.sealGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(held.request),
    })
    const pending = await s.mls.applyRecovery({
      sealed,
      requestID: 'legacy',
      requestKey: held.requestKey,
    })
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    expect(pending, 'legacy adapters must expose only the candidate facade').not.toHaveProperty(
      'group',
    )
    const saved = pending.serialize()
    await s.remove()
    await expect(s.mls.restoreRecovery(saved, held.requestKey)).rejects.toThrow()
  } finally {
    await s.f.close()
  }
})

test('binding renewal revalidates the expected source before retry crypto', async () => {
  const s = await fixture()
  const authenticate = vi.spyOn(Mls, 'authenticateRecoveryReply')
  try {
    const held = await s.capture()
    const pending = await s.mls.capturedRecovery?.applyRecovery(
      held.sealed,
      'owned-recovery',
      held.requestKey,
    )
    if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
    pending.markBindingUnusable()
    s.renew(async () => {
      expect(
        authenticate,
        'calibrate actual reply authentication before resetting',
      ).toHaveBeenCalled()
      const state = await s.f.device.groups.loadState(s.key)
      if (state === null || state.deleted) throw new Error('Missing source')
      await s.f.installRows({ key: s.key, state: { ...state, version: state.version + 1 } })
      authenticate.mockClear()
      return null
    })
    const result = await s.mls.capturedRecovery
      ?.applyRecovery(held.sealed, 'owned-recovery', held.requestKey)
      .catch((error: unknown) => error)
    expect(result, 'changed source refuses before retry authentication').toMatchObject({
      name: 'DisplacedGroupHandleError',
    })
    expect(
      authenticate,
      'fresh admission compares the expected source before private work',
    ).not.toHaveBeenCalled()
  } finally {
    authenticate.mockRestore()
    await s.f.close()
  }
})

test('legacy candidate binding refusals survive fresh command scopes', async () => {
  const s = await fixture()
  try {
    const held = await s.mls.createRecoveryRequest({ requestID: 'legacy-binding' })
    const sealed = await Mls.sealGroupInfo({
      group: s.responder.handle,
      identity: s.responder.identity,
      request: new TextDecoder().decode(held.request),
    })
    const first = await s.mls.applyRecovery({
      sealed,
      requestID: 'legacy-binding',
      requestKey: held.requestKey,
    })
    if (first == null || 'renewalRequired' in first) throw new Error('Missing candidate')
    first.markBindingUnusable()
    const renew = vi.fn(async () => null)
    s.renew(renew)
    expect(
      await s.mls.applyRecovery({
        sealed,
        requestID: 'legacy-binding',
        requestKey: held.requestKey,
      }),
    ).toEqual({
      renewalRequired: true,
    })
    expect(
      renew,
      'a marked legacy binding must renew under fresh command authority',
    ).toHaveBeenCalledOnce()
  } finally {
    await s.f.close()
  }
})

test('live recovery crypto validates source state against retained metadata', async () => {
  const s = await fixture()
  const confirmation = vi.spyOn(Mls, 'confirmationKey')
  try {
    expect((await s.mls.confirmationKey({ position: 'p', commitDigest: 'd' })).key).toHaveLength(32)
    expect(confirmation).toHaveBeenCalledOnce()
    await s.f.corruptState(s.key, 'identity')
    confirmation.mockClear()
    await expect(s.mls.confirmationKey({ position: 'p', commitDigest: 'd' })).rejects.toThrow()
    expect(
      confirmation,
      'source identity validation precedes live confirmation derivation',
    ).not.toHaveBeenCalled()
  } finally {
    confirmation.mockRestore()
    await s.f.close()
  }
})

test.each(['request', 'confirmation'] as const)(
  'standalone public verification uses immutable public group identity (%s)',
  async (kind) => {
    const s = await fixture()
    const { createGroupMLS } = await import('../src/mls.js')
    const { testHandleAccess, testGroupMLSDependencies } = await import('./fixtures/real-group.js')
    const access = testHandleAccess({ handle: () => s.group, adopt: () => {} })
    const dependencies = testGroupMLSDependencies(access)
    const readSource = vi.fn(dependencies.readRecoverySource)
    const verify = vi.fn(nobleCrypto.verify.bind(nobleCrypto))
    const port = createGroupMLS({
      ...dependencies,
      readRecoverySource: readSource,
      crypto: { ...nobleCrypto, verify },
      identity: s.f.identity,
      entrySlot: createLedgerEntrySlot(),
    })
    try {
      const held = await port.createRecoveryRequest({ requestID: 'public-standalone' })
      const binding = {
        groupID: s.key.groupID,
        requestID: 'public-standalone',
        position: 'p',
        commitDigest: 'd',
      }
      const signature = await port.signRecoveryConfirmation(binding)
      expect(readSource, 'calibrate the ordinary source reader').toHaveBeenCalled()
      readSource.mockClear()
      readSource.mockRejectedValue(new PeerRemovedError())
      const privateRead = vi.spyOn(access, 'read').mockRejectedValue(new PeerRemovedError())
      vi.spyOn(access, 'admission').mockReturnValue({
        epoch: Number(s.group.epoch),
        admissible: false,
        reason: 'terminal',
      })
      verify.mockClear()
      if (kind === 'request') {
        expect(await port.verifyRecoveryRequest(held.request)).toMatchObject({
          groupID: s.key.groupID,
        })
      } else {
        expect(await port.verifyRecoveryConfirmation(binding, signature, s.f.identity.id)).toBe(
          true,
        )
      }
      expect(verify).toHaveBeenCalled()
      const refusing = createGroupMLS({
        ...dependencies,
        readRecoverySource: readSource,
        identity: s.f.identity,
        entrySlot: createLedgerEntrySlot(),
        crypto: { ...nobleCrypto, verify: async () => false },
      })
      if (kind === 'request') expect(await refusing.verifyRecoveryRequest(held.request)).toBeNull()
      else
        expect(await refusing.verifyRecoveryConfirmation(binding, signature, s.f.identity.id)).toBe(
          false,
        )
      expect(readSource).not.toHaveBeenCalled()
      expect(privateRead).not.toHaveBeenCalled()
    } finally {
      await s.f.close()
    }
  },
)

test.each(['queued', 'private-await'] as const)(
  'recovery coordinator commands revoke %s cancellation before crypto',
  async (phase) => {
    const { createForkRecoveryRealFixture } = await import('./fixtures/captured-recovery.js')
    const f = await createForkRecoveryRealFixture(true)
    const entered = deferred<void>()
    const release = deferred<void>()
    let work: Promise<unknown> | undefined
    try {
      const reply = await f.reply()
      const authority = await f
        .requester()
        .capturedRecovery?.authoriseForkRecovery?.(reply, f.noticeID)
      if (authority == null) throw new Error('Missing real fork authority')
      const attempt = (await f.snapshot()).forkRecoveryAttempt
      if (attempt == null) throw new Error('Missing real fork attempt')
      const source = registrySourceExecutor(f.local().registry)
      const binding = await source.control.admit(f.key, 'recovery')
      let pause = false
      const suites = vi.fn()
      const verifies = vi.fn()
      const environment = {
        ...f.local().environment,
        options: {
          ...f.local().environment.options,
          cryptoProvider: {
            async getCiphersuiteImpl(id: number) {
              suites()
              const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
              if (pause) {
                entered.resolve()
                await release.promise
              }
              return {
                ...suite,
                signature: {
                  ...suite.signature,
                  async verify(...args: Parameters<typeof suite.signature.verify>) {
                    verifies()
                    return await suite.signature.verify(...args)
                  },
                },
              }
            },
          },
        },
      }
      const input: RecoveryCommands['recovery.checkFork']['input'] = [
        { attempt, reply },
        environment,
      ]
      expect(
        (await source.executor.execute({ binding, command: 'recovery.checkFork', input })).value,
      ).toBe(true)
      expect(verifies, 'calibrate the actual GroupInfo signature primitive').toHaveBeenCalled()
      suites.mockClear()
      verifies.mockClear()
      const controller = new AbortController()
      const reason = new Error('Cancelled recovery command')
      if (phase === 'queued') controller.abort(reason)
      else pause = true
      work = source.executor
        .execute({ binding, command: 'recovery.checkFork', input, signal: controller.signal })
        .catch((error: unknown) => error)
      if (phase === 'private-await') {
        await entered.promise
        controller.abort(reason)
        release.resolve()
      }
      const result = await work
      expect(
        verifies,
        'cancelled recovery cannot invoke a later private primitive',
      ).not.toHaveBeenCalled()
      if (phase === 'queued') expect(suites).not.toHaveBeenCalled()
      expect(result).toBe(reason)
    } finally {
      release.resolve()
      await work
      await f.close()
    }
  },
)

for (const ownership of ['supplied', 'absent'] as const) {
  for (const operation of ['reconcile', 'authorise'] as const) {
    test.each(['live', 'stale'] as const)(
      `retained fork facade ${operation} uses its original binding / ${ownership}: %s`,
      async (lifecycle) => {
        const f = await createForkRecoveryRealFixture(true, {
          ownership,
          backgroundMaintenance: 'gated',
        })
        const authenticate = vi.spyOn(Mls, 'authenticateRecoveryReply')
        try {
          const facade = f.requester().capturedRecovery
          if (facade?.authoriseForkRecovery === undefined) throw new Error('Missing fork facade')
          const first = await f.reply(12)
          expect(await f.inspect(first)).not.toBeNull()
          expect(
            authenticate,
            'calibrate the real reply authentication primitive',
          ).toHaveBeenCalled()
          const authority =
            operation === 'reconcile' ? await facade.authoriseForkRecovery(first, f.noticeID) : null
          const built = authority === null ? null : await f.build(authority, first)
          if (operation === 'reconcile' && built === null)
            throw new Error('Missing saved fork record')
          const later = await f.reply(13)
          const before = await f.snapshot()
          const source = registrySourceExecutor(f.local().registry)
          const origin = await source.control.admit(f.key, 'recovery')
          if (lifecycle === 'stale') {
            source.control.invalidate(f.key, new DisplacedGroupHandleError('Revoked fork facade'))
            // A fresh admission must never revive the retained facade.
            expect((await source.control.admit(f.key, 'recovery')).generation).not.toBe(
              origin.generation,
            )
            await expect(f.requester().exportRecoverySecret()).rejects.toBeInstanceOf(
              DisplacedGroupHandleError,
            )
          }
          authenticate.mockClear()
          const result = await (built === null
            ? facade.authoriseForkRecovery(later, f.noticeID)
            : facade.reconcileCapture(built.record, later)
          ).catch((error: unknown) => error)
          const after = await f.snapshot()
          if (lifecycle === 'stale') {
            expect(
              authenticate,
              'stale facade refuses before authentication',
            ).not.toHaveBeenCalled()
            expect(result).toBeInstanceOf(DisplacedGroupHandleError)
            expect(after.rejoin, 'saved record survives stale reconciliation').toEqual(
              before.rejoin,
            )
            expect(after.settledRejoins, 'stale facade writes no settlement').toEqual(
              before.settledRejoins,
            )
            expect(after.forkRecoveryAttempt, 'stale facade creates no fork attempt').toEqual(
              before.forkRecoveryAttempt,
            )
            expect(after).toEqual(before)
          } else {
            expect(authenticate, 'live facade reaches real reply authentication').toHaveBeenCalled()
            if (operation === 'reconcile') {
              expect(result).toMatchObject({ kind: 'unapplied-later' })
              expect(after.rejoin).toBeNull()
              expect(after.settledRejoins).toHaveLength(before.settledRejoins.length + 1)
            } else {
              expect(result).toMatchObject({ source: f.key, splitEpoch: 10 })
              expect(after.forkRecoveryAttempt).not.toBeNull()
            }
          }
        } finally {
          authenticate.mockRestore()
          await f.close()
        }
      },
    )
  }
}

for (const ownership of ['supplied', 'absent'] as const) {
  test(`reconciliation releases G before follow-up root work / ${ownership}`, async () => {
    const s = await fixture(ownership)
    let followup: Promise<unknown> | undefined
    const original = Recovery.reconcileRecoveryCapture
    const reconcile = vi.spyOn(Recovery, 'reconcileRecoveryCapture')
    try {
      const held = await s.capture()
      const captured = s.mls.capturedRecovery
      if (captured === undefined) throw new Error('Missing captured port')
      const pending = await captured.applyRecovery(held.sealed, 'owned-recovery', held.requestKey)
      if (pending === null || 'renewalRequired' in pending) throw new Error('Missing candidate')
      const record = capturedRecord(pending, held.request, held.requestKey, 'owned-recovery')
      await s.f.installRows({ key: s.key, control: { putRejoin: record } })
      const reply = {
        sealed: held.sealed,
        requestID: 'owned-recovery',
        requestKey: held.requestKey,
        epochFloor: null,
      }
      expect(await captured.reconcileCapture(record, reply)).toEqual({
        kind: 'head-only',
        head: null,
      })
      const before = await s.f.device.groups.ports(s.key).control.load()
      let calls = 0
      let rootProgress = false
      reconcile.mockImplementation(async (params) => {
        const result = await original(params)
        if (++calls === 1) {
          let completed = false
          followup = s.entry
            .read(s.key.groupID, async () => {
              completed = true
            })
            .catch((error: unknown) => error)
          await flushReady()
          rootProgress = completed
          if (!completed) throw new Error('Follow-up root depends on held G')
          await followup
          followup = s.f.installRows({
            key: s.key,
            control: {
              forkHalt: {
                eventID: forkEventID(s.key),
                detectedAt: Date.now(),
                evidence: {
                  kind: 'unexplained-own-commit',
                  epoch: record.target.groupInfoEpoch,
                  position: 'held-position',
                  digest: record.digest,
                },
              },
            },
          })
          await followup
        }
        return result
      })
      const result = await captured.reconcileCapture(record, reply).catch((error: unknown) => error)
      expect(rootProgress, 'follow-up root entry progresses after reconciliation releases G').toBe(
        true,
      )
      expect(calls, 'the orchestration seam runs outside the source command').toBeGreaterThan(0)
      expect(result).toEqual({ kind: 'head-only', head: null })
      const after = await s.f.device.groups.ports(s.key).control.load()
      expect(after.cursor).toEqual(before.cursor)
      expect(after.forkHalt?.eventID).toBe(forkEventID(s.key))
    } finally {
      reconcile.mockRestore()
      await followup
      await s.f.close()
    }
  })
}
