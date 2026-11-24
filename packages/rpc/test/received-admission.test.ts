import { testReceivedAdmissionConformance } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import { EvictionRefused } from '../src/admission.js'
import { sourceDrainAdmission } from '../src/app-drain-giveup.js'
import { bindControlBatch } from '../src/control-batch.js'
import * as coordinatorModule from '../src/drain-coordinator.js'
import { removalLifecycle } from '../src/removal.js'
import { testAdmission } from './fixtures/admission.js'
import { publishCommit } from './fixtures/commits.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS, memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

test('received drain prerequisite keeps the occurrence and clears tentative anchor state', async () => {
  const secret = new Uint8Array(32).fill(74)
  const hub = new FakeHub()
  const member = makeMLSPeer(hub, 'alice', secret, { members: ['alice', 'bob'] })
  try {
    await member.peer.replay()
    const before = await member.control.load()
    const report: EvictionReport = {
      key: member.control.key,
      lifecycleGeneration: 0,
      transition: 'received-eviction',
      path: 'received',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [0],
    }
    const process = vi.spyOn(member.mls, 'processCommit').mockResolvedValueOnce({
      applied: false,
      advanced: false,
      prerequisite: { kind: 'app-drain', report },
    })
    await publishCommit({
      authenticator: memoryAuthenticator(member.mls),
      hub,
      senderDID: 'alice',
      committerDID: 'bob',
      recoverySecret: secret,
      epoch: 1,
    })
    await member.controlWalk.walkCommits()
    expect(process).toHaveBeenCalledTimes(1)
    expect(await member.control.load()).toEqual(before)
    expect(member.mls.epoch()).toBe(1)
    expect((await member.anchorStore.load())?.pending).toBeUndefined()
  } finally {
    await member.peer.dispose()
    await member.peer.drained()
    vi.restoreAllMocks()
  }
})

for (const obligated of [false, true]) {
  testReceivedAdmissionConformance({
    label: `rpc memory double / obligated=${obligated}`,
    createFixture: async () => {
      const options = {
        groupID: crypto.randomUUID(),
        localDID: 'bob',
        members: ['alice', 'bob'],
        obligated,
      }
      const mls = createMemoryGroupMLS(options)
      await mls.persistInitialState()
      const author = createMemoryGroupMLS({ ...options, localDID: 'alice' })
      return {
        obligated,
        mls,
        commit: { commit: author.buildCommit([], { removes: ['bob'] }), context: {} },
        snapshot: () => mls.readEvidence(),
        observePersist: (observe) =>
          mls.database().seam('before-save', async () => {
            observe()
          }),
        restart: async () => {
          const restarted = createMemoryGroupMLS({ ...options, hostDB: mls.database() })
          const state = await mls.database().loadState(options.groupID)
          if (state === null) throw new Error('Missing saved state')
          restarted.restoreState(state)
          return restarted
        },
      }
    },
  })
}

test('buffered missing admission fails closed with a bounded attempt count', async () => {
  const secret = new Uint8Array(32).fill(75)
  const hub = new FakeHub()
  const mls = createMemoryGroupMLS({
    recoverySecret: secret,
    localDID: 'alice',
    members: ['alice', 'bob'],
  })
  const missing = new Error('Missing eviction admission')
  missing.name = 'AdmissionMissingError'
  const release = defer<void>()
  const fetched = defer<void>()
  let attempts = 0
  const prepare = vi.fn(async () => {
    if (++attempts > 1) throw new Error('Unexpected control re-entry')
    await release.promise
    throw missing
  })
  bindControlBatch(mls, { key: mls.control().key, run: prepare })
  const createCoordinator = coordinatorModule.createDrainCoordinator
  let coordinator: ReturnType<typeof createCoordinator> | undefined
  vi.spyOn(coordinatorModule, 'createDrainCoordinator').mockImplementation((params) => {
    coordinator = createCoordinator(params)
    return coordinator
  })
  const member = makeMLSPeer(hub, 'alice', secret, { mls })
  try {
    await member.peer.replay()
    const before = await member.control.load()
    if (coordinator === undefined) throw new Error('Missing coordinator')
    const report: EvictionReport = {
      key: member.control.key,
      lifecycleGeneration: 0,
      transition: 'missing-admission',
      path: 'received',
      fromEpoch: 1,
      toEpoch: 2,
      removal: false,
      evicted: [],
    }
    await expect(member.peer.drainSource(report)).resolves.toMatchObject({ kind: 'proven' })
    // The stale source transition has the same string; this operation now occupies control.
    coordinator.selectCandidate('control', report)

    const fetchTopic = hub.fetchTopic.bind(hub)
    const fetch = vi.spyOn(hub, 'fetchTopic').mockImplementation(async (input) => {
      fetched.resolve()
      return fetchTopic(input)
    })
    await publishCommit({
      authenticator: memoryAuthenticator(mls),
      hub,
      senderDID: 'bob',
      committerDID: 'bob',
      recoverySecret: secret,
      epoch: mls.epoch(),
    })
    const replayed = expect(member.peer.replay()).rejects.toBe(missing)
    await fetched.promise
    release.resolve()
    await replayed
    expect(coordinator.detail()).toMatchObject({ lastError: missing, nextRetryAt: null })
    removalLifecycle(sourceDrainAdmission(member.peer))?.captureAbandon(report)()
    expect(coordinator.detail()).toMatchObject({ lastError: missing, nextRetryAt: null })

    vi.useFakeTimers()
    await vi.advanceTimersByTimeAsync(120_000)
    expect(prepare).toHaveBeenCalledTimes(1)
    expect(await member.control.load()).toEqual(before)
    fetch.mockClear()
    await expect(member.peer.replay()).rejects.toBe(missing)
    expect(fetch).not.toHaveBeenCalled()
    await publishCommit({
      authenticator: memoryAuthenticator(mls),
      hub,
      senderDID: 'bob',
      committerDID: 'bob',
      recoverySecret: secret,
      epoch: mls.epoch(),
    })
    await vi.advanceTimersByTimeAsync(120_000)
    expect(prepare).toHaveBeenCalledTimes(1)
  } finally {
    release.resolve()
    vi.useRealTimers()
    await member.peer.dispose()
    await member.peer.drained()
    vi.restoreAllMocks()
  }
})

test('pending-backed peer obligates a reused memory MLS double', async () => {
  const secret = new Uint8Array(32).fill(76)
  const mls = createMemoryGroupMLS({
    groupID: crypto.randomUUID(),
    recoverySecret: secret,
    localDID: 'alice',
    members: ['alice', 'bob'],
  })
  const author = createMemoryGroupMLS({
    groupID: mls.control().key.groupID,
    recoverySecret: secret,
    localDID: 'bob',
    members: ['alice', 'bob'],
  })
  const member = makeMLSPeer(new FakeHub(), 'alice', secret, {
    mls,
    handlers: { 'chat/posted': async () => {} },
  })
  try {
    await member.peer.replay()
    const before = await mls.readEvidence()
    await expect(
      mls.processCommit({ commit: author.buildCommit([], { removes: ['alice'] }), context: {} }),
    ).rejects.toMatchObject({ name: 'AdmissionMissingError' })
    expect(await mls.readEvidence()).toEqual(before)
  } finally {
    await member.peer.dispose()
    await member.peer.drained()
  }
})

test('obligated memory double reports the exact non-removal eviction set', async () => {
  const options = {
    groupID: crypto.randomUUID(),
    localDID: 'bob',
    members: ['alice', 'bob'],
    epoch: 0,
    retainKeysForEpochs: 2,
    obligated: true,
  }
  const mls = createMemoryGroupMLS(options)
  mls.setReceiveState(new Uint8Array([3]))
  await mls.persistInitialState()
  const author = createMemoryGroupMLS({ ...options, localDID: 'alice' })
  for (let i = 0; i < 3; i++) {
    mls.setReceiveState(new Uint8Array([i]))
    await mls.database().saveState(options.groupID, mls.serializeState())
    const commit = author.buildCommit()
    await author.adopt(commit)
    expect(
      await mls.processCommit({ commit, context: {}, admission: testAdmission }),
    ).toMatchObject({ applied: true })
    if (i === 1) {
      mls.setReceiveHistory(mls.receiveHistory().filter(([epoch]) => epoch !== 1))
      await mls.database().saveState(options.groupID, mls.serializeState())
    }
  }
  mls.setReceiveState(new Uint8Array([3]))
  await mls.database().saveState(options.groupID, mls.serializeState())
  const admit = vi.fn(() => null)
  const before = await mls.readEvidence()
  expect(
    await mls.processCommit({
      commit: author.buildCommit(),
      context: {},
      admission: { admit, validate: () => true },
    }),
  ).toMatchObject({
    applied: false,
    prerequisite: { kind: 'app-drain', report: { removal: false, evicted: [0] } },
  })
  expect(admit).toHaveBeenCalledWith(
    expect.objectContaining({ fromEpoch: 3, toEpoch: 4, evicted: [0] }),
  )
  expect(await mls.readEvidence()).toEqual(before)
})

test('a buffered control refusal settling after disposal is silently ignored', async () => {
  const secret = new Uint8Array(32).fill(76)
  const hub = new FakeHub()
  const mls = createMemoryGroupMLS({
    recoverySecret: secret,
    localDID: 'alice',
    members: ['alice', 'bob'],
  })
  const entered = defer<void>()
  const release = defer<void>()
  const report: EvictionReport = {
    key: mls.control().key,
    lifecycleGeneration: 0,
    transition: 'late-refusal',
    path: 'received',
    fromEpoch: 1,
    toEpoch: 2,
    removal: false,
    evicted: [],
  }
  bindControlBatch(mls, {
    key: report.key,
    run: async () => {
      entered.resolve()
      await release.promise
      throw new EvictionRefused(report)
    },
  })
  const create = coordinatorModule.createDrainCoordinator
  let coordinator: ReturnType<typeof create> | undefined
  vi.spyOn(coordinatorModule, 'createDrainCoordinator').mockImplementation((params) => {
    coordinator = create(params)
    return coordinator
  })
  const member = makeMLSPeer(hub, 'alice', secret, { mls })
  if (coordinator === undefined) throw new Error('Missing coordinator')
  const select = vi.spyOn(coordinator, 'selectCandidate')
  try {
    await member.peer.replay()
    await publishCommit({
      authenticator: memoryAuthenticator(mls),
      hub,
      senderDID: 'bob',
      committerDID: 'bob',
      recoverySecret: secret,
      epoch: mls.epoch(),
    })
    await entered.promise
    const disposing = member.peer.dispose()
    release.resolve()
    await disposing
    await expect(member.peer.drained()).resolves.toBeUndefined()
    expect(
      select,
      'late refusal must not select on the disposed coordinator',
    ).not.toHaveBeenCalled()
  } finally {
    release.resolve()
    await member.peer.dispose()
    await member.peer.drained()
    vi.restoreAllMocks()
  }
})
