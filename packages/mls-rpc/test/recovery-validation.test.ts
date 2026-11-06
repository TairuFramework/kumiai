import * as Mls from '@kumiai/mls'
import { PeerRemovedError } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { entryCapability } from '../src/entry-capability.js'
import * as Codec from '../src/recovery-codec.js'
import { decodeRecoveryRecord } from '../src/recovery-record.js'
import { registryRecoveryCoordinator } from '../src/registry/recovery-coordinator.js'
import { registrySourceExecutor } from '../src/registry/source-executor.js'
import { deferred } from '../src/runtime.js'
import { switchRecovery } from './fixtures/managed-recovery.js'
import { createRegistryFixture } from './fixtures/registry.js'
import { flushReady } from './fixtures/source-executor.js'

async function setup() {
  const f = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'seeded',
    groupID: 'validation',
  })
  const key = { groupID: 'validation', incarnation: 1 }
  const recovery = await f.confirmedRecovery(key, { confirm: true, format: 'captured' })
  if (!('format' in recovery.record)) throw new Error('Expected captured record')
  const record = recovery.record
  const source = registrySourceExecutor(f.registry)
  const binding = await source.control.admit(key, 'recovery')
  const registered = entryCapability(f.device.groups)
  if (registered === null) throw new Error('Missing entry')
  const entry = registered
  const validate = (input = record) =>
    source.executor.execute({
      binding,
      command: 'recovery.validateCandidate',
      input,
    })
  const abandon = () =>
    registryRecoveryCoordinator(f.registry).prepareBranchAbandonment({
      source: key,
      destination: { ...key, incarnation: 2 },
      mutationID: 'abandon',
    })
  async function remove(onPrepare?: () => void) {
    const mutationID = crypto.randomUUID()
    await entry.run(
      { groupID: key.groupID, mutationID },
      async (reads, closing) => {
        onPrepare?.()
        const state = await reads.state(key.incarnation)
        if (state === null || state.deleted) throw new Error('Missing source')
        const terminal = { ...state, version: state.version + 1, terminal: true }
        return closing.freeze({
          source: key,
          reason: 'terminal',
          prepared: { expected: await reads.lifetime(), value: terminal },
          domain: { states: [terminal], lifetime: null },
        })
      },
      async (stores, terminal) => {
        await stores.incarnation(key.incarnation).control.apply({ deleteRejoin: true }, mutationID)
        await stores.incarnation(key.incarnation).state.save(terminal)
      },
    )
  }
  const switchSource = () =>
    switchRecovery(f.registry, recovery.candidate, {
      source: recovery.source,
      rejoinID: record.id,
      proof: recovery.proof,
      write: {
        mutationID: record.switchMutationID as string,
        source: { rejoinID: record.id },
        destination: {
          control: { cursor: { position: recovery.proof.position, epoch: record.epochAfter } },
        },
      },
    })
  return {
    switchSource,
    f,
    key,
    recovery: { ...recovery, record },
    binding,
    validate,
    abandon,
    remove,
    entry,
  }
}

test('ordinary record reads never decrypt recovery candidates', async () => {
  const s = await setup()
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  try {
    await s.validate()
    expect(decode.mock.calls.length).toBeGreaterThan(0)
    expect(auth.mock.calls.length).toBeGreaterThan(0)
    const forged = { ...s.recovery.record, requestID: 'forged-association' }
    expect(decodeRecoveryRecord(forged).record.requestID).toBe('forged-association')
    await expect(s.validate(forged)).rejects.toThrow()
    await s.remove()
    decode.mockClear()
    auth.mockClear()
    restore.mockClear()
    expect(decodeRecoveryRecord(forged).record.requestID).toBe('forged-association')
    expect(await registryRecoveryCoordinator(s.f.registry).readRecoveryRecord(s.key)).toBeNull()
    await s.f.safety().status(s.key)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(auth).toHaveBeenCalledTimes(0)
    expect(restore).toHaveBeenCalledTimes(0)
  } finally {
    decode.mockRestore()
    auth.mockRestore()
    restore.mockRestore()
    await s.f.close()
  }
})

test('candidate identity is verified before installation', async () => {
  const s = await setup()
  try {
    const expected = {
      groupID: 'validation',
      incarnation: 2,
      epoch: Number(s.recovery.candidate.epoch),
      authenticator: s.recovery.candidate.state.keySchedule.epochAuthenticator,
    }
    expect((await s.validate()).value).toEqual(expected)
    expect(s.recovery.record.candidateIdentity).toEqual(expected)
    for (const candidateIdentity of [
      { ...expected, incarnation: 3 },
      { ...expected, epoch: expected.epoch + 1 },
      { ...expected, authenticator: new Uint8Array(expected.authenticator.length) },
    ])
      await expect(s.validate({ ...s.recovery.record, candidateIdentity })).rejects.toThrow()
    await expect(s.validate({ ...s.recovery.record, digest: 'wrong-commit' })).rejects.toThrow()
    await s.f.installRows({
      key: s.key,
      control: {
        putRejoin: {
          ...s.recovery.record,
          candidateIdentity: {
            ...expected,
            authenticator: new Uint8Array(expected.authenticator.length),
          },
        },
      },
    })
    await expect(s.switchSource()).rejects.toThrow()
    expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
  } finally {
    await s.f.close()
  }
})

test('branch abandonment is an owned recovery command', async () => {
  const s = await setup()
  const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
  const actual = Mls.authenticateRecoveryReply
  const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
  const restore = vi.spyOn(Mls, 'restoreGroup')
  const entered = deferred<void>()
  const release = deferred<void>()
  let work: Promise<unknown> | undefined
  let removal: Promise<void> | undefined
  try {
    await s.abandon()
    expect(auth.mock.calls.length).toBeGreaterThan(0)
    auth.mockImplementationOnce(async (...args) => {
      entered.resolve()
      await release.promise
      return actual(...args)
    })
    work = s.abandon()
    void work.catch(() => {})
    await entered.promise
    let removalStarted = false
    removal = s.remove(() => {
      removalStarted = true
    })
    void removal.catch(() => {})
    await flushReady()
    expect(removalStarted, 'removal waits for nested abandonment authentication').toBe(false)
    release.resolve()
    await work
    await removal
    decode.mockClear()
    auth.mockClear()
    restore.mockClear()
    await expect(s.abandon()).rejects.toBeInstanceOf(PeerRemovedError)
    expect(decode).toHaveBeenCalledTimes(0)
    expect(auth).toHaveBeenCalledTimes(0)
    expect(restore).toHaveBeenCalledTimes(0)
  } finally {
    release.resolve()
    await Promise.allSettled([work, removal])
    decode.mockRestore()
    auth.mockRestore()
    restore.mockRestore()
    await s.f.close()
  }
})

test.each(['quarantined', 'superseded'] as const)(
  'branch abandonment refuses a %s source before private work',
  async (state) => {
    const s = await setup()
    const decode = vi.spyOn(Codec, 'decodeCapturedRecoveryCandidate')
    const auth = vi.spyOn(Mls, 'authenticateRecoveryReply')
    const restore = vi.spyOn(Mls, 'restoreGroup')
    try {
      await s.abandon()
      expect(auth.mock.calls.length).toBeGreaterThan(0)
      auth.mockClear()
      if (state === 'superseded') {
        await s.switchSource()
        expect(
          auth.mock.calls.length,
          'switch preparation authenticates its abandonment',
        ).toBeGreaterThan(0)
      } else {
        await s.entry.run(
          { groupID: s.key.groupID, mutationID: 'quarantine' },
          async (reads) => {
            const lifetime = await reads.lifetime()
            if (lifetime === null) throw new Error('Missing lifetime')
            return {
              expected: lifetime,
              value: {
                ...lifetime,
                restorePending: true,
                revision: lifetime.revision + 1,
                mutationID: 'quarantine',
              },
            }
          },
          async (stores, lifetime) => {
            await stores.lifetime.save(lifetime)
          },
        )
      }
      decode.mockClear()
      auth.mockClear()
      restore.mockClear()
      expect(decodeRecoveryRecord(s.recovery.record).kind).toBe('captured')
      await registryRecoveryCoordinator(s.f.registry).readRecoveryRecord(s.key)
      await s.f.safety().status(s.key)
      await expect(s.abandon()).rejects.toThrow()
      await expect(s.validate()).rejects.toThrow()
      expect(decode, 'closed source starts no private candidate decode').toHaveBeenCalledTimes(0)
      expect(auth).toHaveBeenCalledTimes(0)
      expect(restore).toHaveBeenCalledTimes(0)
    } finally {
      decode.mockRestore()
      auth.mockRestore()
      restore.mockRestore()
      await s.f.close()
    }
  },
)

test('candidate identity and destination remain absent after a failed installation', async () => {
  const s = await setup()
  try {
    const before = await s.f.inspectRows()
    s.f.armWorkFault(s.recovery.record.switchMutationID as string, 'before-commit')
    await expect(s.switchSource()).rejects.toThrow()
    expect(await s.f.inspectRows()).toEqual(before)
    expect(await s.f.device.groups.loadState({ ...s.key, incarnation: 2 })).toBeNull()
    expect(await s.entry.read(s.key.groupID, (reads) => reads.metadata(2))).toBeNull()
  } finally {
    await s.f.close()
  }
})
