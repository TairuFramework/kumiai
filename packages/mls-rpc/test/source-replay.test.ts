import type { GroupOptions } from '@kumiai/mls'
import * as Mls from '@kumiai/mls'
import { PeerRemovedError } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { createLedgerEntrySlot } from '../src/mls.js'
import * as Codec from '../src/recovery-codec.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { createRegistryGroupMLS } from '../src/registry-group-mls.js'
import { deferred } from '../src/runtime.js'
import { flushReady } from './fixtures/source-executor.js'
import { sourceReplayFixture as setup } from './fixtures/source-replay.js'

test('direct switch refuses before candidate capture', async () => {
  const s = await setup()
  const capture = vi.spyOn(Mls, 'relinquishSend')
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  try {
    const candidate = await s.managed()
    await s.remove()
    capture.mockClear()
    decode.mockClear()
    restore.mockClear()
    const result = await s.switchCandidate(candidate).catch((error: unknown) => error)
    expect(capture, 'terminal admission precedes candidate capture').not.toHaveBeenCalled()
    expect(decode, 'terminal admission precedes candidate decode').not.toHaveBeenCalled()
    expect(restore, 'terminal admission precedes candidate restoration').not.toHaveBeenCalled()
    expect(result).toBeInstanceOf(PeerRemovedError)
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})

test('semantic adopted replay uses no private candidate restore', async () => {
  const s = await setup()
  const capture = vi.spyOn(Mls, 'relinquishSend')
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  try {
    const candidate = await s.managed()
    const destination = await s.switchCandidate(candidate)
    capture.mockClear()
    decode.mockClear()
    restore.mockClear()
    expect(await s.switchCandidate(candidate)).toEqual(destination)
    expect(
      capture,
      'adopted replay compares stored identity without candidate capture',
    ).not.toHaveBeenCalled()
    expect(decode, 'adopted replay never decodes private candidate bytes').not.toHaveBeenCalled()
    expect(restore, 'adopted replay never restores private state').not.toHaveBeenCalled()
    await expect(
      s.f.registry.switchIncarnation(candidate, {
        ...s.params,
        proof: { ...s.params.proof, payloadDigest: 'different-semantic-tuple' },
      }),
    ).rejects.toThrow()
    expect(capture).not.toHaveBeenCalled()
    expect(decode).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
    expect(
      (
        await s.source.executor.execute({
          binding: s.binding,
          command: 'recovery.resolveSwitch',
          input: [s.record],
        })
      ).value,
    ).toEqual({ kind: 'committed', destination })
    expect(restore).not.toHaveBeenCalled()
    expect(await registryRecoveryCoordinator(s.f.registry).resolveRecoverySwitch(s.record)).toEqual(
      { kind: 'committed', destination },
    )
  } finally {
    vi.restoreAllMocks()
    await s.f.close()
  }
})

test('resolution refuses removal before candidate decode', async () => {
  const s = await setup()
  const entered = deferred<void>()
  const release = deferred<void>()
  const original = s.f.device.groups.resolve
  const resolve = vi.spyOn(s.f.device.groups, 'resolve').mockImplementation(async (...args) => {
    try {
      return await original(...args)
    } finally {
      entered.resolve()
      await release.promise
    }
  })
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  let work: Promise<unknown> | undefined
  try {
    work = registryRecoveryCoordinator(s.f.registry)
      .resolveRecoverySwitch(s.record)
      .catch((error: unknown) => error)
    await entered.promise
    await s.remove()
    decode.mockClear()
    auth.mockClear()
    restore.mockClear()
    release.resolve()
    expect(await work).toBeInstanceOf(PeerRemovedError)
    expect(decode, 'resolution after removal decodes nothing').not.toHaveBeenCalled()
    expect(auth).not.toHaveBeenCalled()
    expect(restore).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await work
    resolve.mockRestore()
    vi.restoreAllMocks()
    await s.f.close()
  }
})

for (const primitive of ['authentication', 'restore'] as const) {
  test(`replay retains ownership through authentication and restore: ${primitive}`, async () => {
    const entered = deferred<void>()
    const release = deferred<void>()
    let paused = false
    let enabled = false
    const calls = vi.fn()
    let removal: Promise<void> | undefined
    const pause = async () => {
      calls()
      if (enabled && !paused) {
        paused = true
        entered.resolve()
        await release.promise
      }
    }
    const provider: GroupOptions['cryptoProvider'] = {
      async getCiphersuiteImpl(id) {
        const suite = await Mls.nobleCryptoProvider.getCiphersuiteImpl(id)
        return {
          ...suite,
          hpke: {
            ...suite.hpke,
            async open(...args) {
              await pause()
              return suite.hpke.open(...args)
            },
          },
        }
      },
    }
    const s = await setup(primitive === 'authentication' ? { cryptoProvider: provider } : {})
    let replay: ReturnType<typeof s.replay> | undefined
    const apply = Mls.GroupHandle.prototype.applyLedgerEntries
    const spy =
      primitive === 'restore'
        ? vi
            .spyOn(Mls.GroupHandle.prototype, 'applyLedgerEntries')
            .mockImplementation(async function (this: Mls.GroupHandle, ...args) {
              await pause()
              return await apply.apply(this, args)
            })
        : undefined
    try {
      await s.replay()
      expect(calls, 'live replay reaches the actual nested primitive').toHaveBeenCalled()
      calls.mockClear()
      enabled = true
      replay = s.replay()
      await entered.promise
      let prepared = false
      let committed = false
      removal = s
        .remove(() => {
          prepared = true
        })
        .then(() => {
          committed = true
        })
      await flushReady()
      expect(prepared, 'removal cannot prepare while replay retains G').toBe(false)
      expect(committed).toBe(false)
      release.resolve()
      const candidate = (await replay).value
      await removal
      calls.mockClear()
      const result = await s.switchCandidate(candidate).catch((error: unknown) => error)
      expect(result, 'switch re-admits independently after replay releases G').toBeInstanceOf(
        PeerRemovedError,
      )
      expect(calls).not.toHaveBeenCalled()
    } finally {
      release.resolve()
      await replay?.catch(() => {})
      await removal
      spy?.mockRestore()
      await s.f.close()
    }
  })
}

test('switch rollback revalidates frozen source and candidate', async () => {
  const s = await setup()
  try {
    const port = await createRegistryGroupMLS({
      registry: s.f.registry,
      key: s.key,
      identity: s.f.identity,
      recovery: s.f.environment,
      target: { targetID: 'registry-recovery-hub', topicID: 'commits/replay' },
      entrySlot: createLedgerEntrySlot(),
    })
    const candidate = await s.managed()
    s.f.armWorkFault(s.params.write.mutationID, 'after-first-write')
    await expect(s.switchCandidate(candidate)).rejects.toThrow()
    await expect(port.exportRecoverySecret()).rejects.toThrow()
    expect((await s.source.control.admit(s.key, 'recovery')).generation).not.toBe(
      s.binding.generation,
    )
    expect(await s.switchCandidate(candidate)).toEqual({ ...s.key, incarnation: 2 })
  } finally {
    await s.f.close()
  }
})

test('switch rollback refuses changed frozen guards before candidate work', async () => {
  const s = await setup()
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  try {
    const candidate = await s.managed()
    s.f.armWorkFault(s.params.write.mutationID, 'after-first-write')
    await expect(s.switchCandidate(candidate)).rejects.toThrow()
    await s.f.device.groups
      .ports(s.key)
      .control.apply(
        { putOutcomes: [{ id: 'changed-domain', opID: null, kind: 'unknown', at: 1 }] },
        crypto.randomUUID(),
      )
    decode.mockClear()
    await expect(s.switchCandidate(candidate)).rejects.toThrow()
    expect(
      decode,
      'fresh rollback authority checks every frozen guard before private preparation',
    ).not.toHaveBeenCalled()
    expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
  } finally {
    decode.mockRestore()
    await s.f.close()
  }
})

test.each(['reconstructed', 'manual'] as const)(
  'replay authenticates its exact saved record before restoration: %s',
  async (variant) => {
    const s = await setup()
    let f = s.f
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const authenticate = vi.spyOn(Mls, 'authenticateRecoveryReply')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      let authorisationID: string | undefined
      if (variant === 'reconstructed') f = await f.reopen()
      else {
        const manual = f.manualRecovery()
        const selected = await manual.authoriseManualRecovery(s.key, {
          mode: 'resync',
          targetID: s.record.target.targetID,
          commitTopicID: s.record.target.topicID,
          allowOpenFork: false,
        })
        authorisationID = selected.id
        await manual
          .manualRecoveryControl(selected.id)
          .apply(
            { putRejoin: { ...s.record, trigger: 'manual', authorisationID: selected.id } },
            crypto.randomUUID(),
          )
      }
      const { registrySourceExecutor } = await import('../src/registry/source-executor.js')
      const source = registrySourceExecutor(f.registry)
      const binding = await source.control.admit(s.key, 'recovery')
      const replay = () =>
        source.executor.execute({
          binding,
          command: 'recovery.replay',
          input: { key: s.key, recordID: s.record.id, authorisationID },
        })
      decode.mockClear()
      authenticate.mockClear()
      restore.mockClear()
      expect(Object.keys((await replay()).value)).toEqual(['id'])
      expect(decode, 'live saved replay reaches its actual candidate decoder').toHaveBeenCalled()
      expect(
        authenticate,
        'live saved replay reaches actual reply authentication',
      ).toHaveBeenCalled()
      expect(restore, 'live saved replay reaches actual private restoration').toHaveBeenCalled()
      const state = await f.device.groups.loadState(s.key)
      if (state === null || state.deleted) throw new Error('Missing source')
      await f.installRows({
        key: s.key,
        state: { ...state, version: state.version + 1, terminal: true },
        control: { deleteRejoin: true },
      })
      decode.mockClear()
      authenticate.mockClear()
      restore.mockClear()
      const result = await replay().catch((error: unknown) => error)
      expect(result).toBeInstanceOf(PeerRemovedError)
      expect(decode).not.toHaveBeenCalled()
      expect(authenticate).not.toHaveBeenCalled()
      expect(restore).not.toHaveBeenCalled()
    } finally {
      vi.restoreAllMocks()
      await f.close()
    }
  },
)

test('resolution command is registered before peer orchestration', async () => {
  const s = await setup()
  try {
    const result = await s.source.executor
      .execute({ binding: s.binding, command: 'recovery.resolveSwitch', input: [s.record] })
      .catch((error: unknown) => error)
    expect(result).toMatchObject({ value: { kind: 'rolled-back' } })
  } finally {
    await s.f.close()
  }
})

test('direct switch preparation rejects an unrestricted write before candidate work', async () => {
  const s = await setup()
  const restore = vi.spyOn(Mls, 'restoreGroup')
  try {
    const candidate = await s.managed()
    restore.mockClear()
    const write = {
      ...s.params.write,
      destination: { control: { ...s.params.write.destination.control, applied: [] } },
    }
    const result = await s.source.executor
      .execute({
        binding: s.binding,
        command: 'recovery.switch.prepare',
        input: [candidate, { ...s.params, write }],
      })
      .catch((error: unknown) => error)
    expect(result).toBeInstanceOf(TypeError)
    expect(restore).not.toHaveBeenCalled()
    expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
  } finally {
    restore.mockRestore()
    await s.f.close()
  }
})

test('switch copies candidate data before entering an owner', async () => {
  const s = await setup()
  try {
    const candidate = await s.managed()
    const readID = vi.fn(() => {
      s.entry.assertRoot()
      return candidate.id
    })
    const input = {
      get id() {
        return readID()
      },
    }
    const result = await s.switchCandidate(input).catch((error: unknown) => error)
    expect(result).toEqual({ ...s.key, incarnation: 2 })
    expect(readID, 'host getters run once during root data admission').toHaveBeenCalledTimes(1)
    readID.mockClear()
    expect(await s.switchCandidate(input)).toEqual({ ...s.key, incarnation: 2 })
    expect(readID).toHaveBeenCalledTimes(1)
  } finally {
    await s.f.close()
  }
})
