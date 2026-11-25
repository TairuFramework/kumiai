import { existsSync, readFileSync } from 'node:fs'
import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import type { CoverageToken, EvictionReport } from '../src/admission.js'
import { encodeAppAAD } from '../src/app-aad.js'
import * as laneModule from '../src/app-lane.js'
import { createAppLane, type DrainAuthority } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import * as coordinatorModule from '../src/drain-coordinator.js'
import { createDrainCoordinator } from '../src/drain-coordinator.js'
import { type Obligation, obligationKey } from '../src/drain-obligations.js'
import * as operationModule from '../src/drain-operation.js'
import { createDrainReservation } from '../src/drain-reservation.js'
import * as traversalModule from '../src/drain-traversal.js'
import { runDrainAttempt } from '../src/drain-traversal.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createHostBoundary, peerHostFields, wrapPeerHost } from '../src/host-boundary.js'
import { createHubMux } from '../src/hub-mux.js'
import { createIntakeBudget } from '../src/intake-budget.js'
import { decodeRecoveryVerdict } from '../src/recovery.js'
import { createRetainedIngress } from '../src/retained-ingress.js'
import { APP_TOPIC_LABEL, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import {
  encodeSignedRecoveryConfirmation,
  publishedCommitBytes,
  publishedCommitDigest,
  publishNextCommit,
} from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import * as memoryMLSModule from './fixtures/memory-group-mls.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { chat, makeMLSPeer, type TestPeer } from './fixtures/peer.js'
import { drainUntil } from './fixtures/recovery-clock.js'

const peers: Array<TestPeer> = []
afterEach(async () => {
  await Promise.all(
    peers.splice(0).map(async ({ peer }) => {
      await peer.dispose()
      await peer.drained()
    }),
  )
  vi.restoreAllMocks()
})

test('fetch failure stays pending, never drops; serving frames resumes without a push', async () => {
  const secret = new Uint8Array(32).fill(191)
  const topicID = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  class Hub extends DurableFakeHub {
    fail = false
    override async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
      if (this.fail && params.topicID === topicID) throw new Error('app log offline')
      return super.fetchTopic(params)
    }
  }
  const hub = new Hub()
  const records = new Map<string, PendingAppFrame>()
  const reader = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    retainedEpochs: 4,
    pending: {
      persistOpened: async (_state, record) => {
        records.set(record.frame.id, record)
      },
      list: async () => [...records.values()],
      complete: async (id) => {
        records.delete(id)
      },
    },
  })
  const seen = vi.fn()
  const bob = makeMLSPeer(hub, 'bob', secret, { crypto: reader, handlers: { 'chat/posted': seen } })
  peers.push(bob)
  await bob.peer.replay()
  hub.detach('bob')
  hub.fail = true
  await hub.publish({
    topicID,
    senderDID: 'alice',
    retain: 'log',
    payload: await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'retained' } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
  const author = createMemoryGroupMLS({ recoverySecret: secret })
  author.restoreState(bob.mls.serializeState())
  for (const epoch of [1, 2, 3, 4, 5, 6]) {
    await publishNextCommit(author, { hub, senderDID: 'alice', recoverySecret: secret, epoch })
    await bob.controlWalk.reconcileCommitPrefix()
  }
  expect(bob.mls.epoch(), 'eviction must yield while the retained app log is offline').toBe(5)
  expect(seen).not.toHaveBeenCalled()
  await expect(bob.peer.outcomes()).resolves.toBeDefined()
  hub.fail = false
  await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
  await vi.waitFor(() => expect(bob.mls.epoch()).toBe(7))
})

test('duplicate retained ingress does not churn its version or subscription', () => {
  const holder = createRetainedIngress()
  const observed = vi.fn()
  holder.subscribe(observed)
  const entry = { topicID: 'topic:chat', logPosition: '001', bytes: new Uint8Array([1]) }
  holder.add(entry)
  const version = holder.version()
  holder.add({ ...entry })
  expect(holder.version()).toBe(version)
  expect(observed).toHaveBeenCalledTimes(1)
})

// The coordinator uses real mux observation, fake crypto and durable app staging.

const cleanups: Array<() => void | Promise<void>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
  vi.unstubAllGlobals()
  vi.useRealTimers()
})
async function coordinatorFixture(
  options: {
    holder?: ReturnType<typeof createRetainedIngress>
    pause?: () => boolean
    clock?: { current(): number }
    deferInitialised?: boolean
    coordinatorFirst?: boolean
    isAdopted?: (report: EvictionReport) => Promise<boolean>
  } = {},
) {
  const hub = new FakeHub()
  const holder = options.holder ?? createRetainedIngress()
  const budgetSubscriptions: Array<{ listener: () => void; unsubscribe: () => void }> = []
  const subscribeBudget = holder.budget.subscribe
  if (options.coordinatorFirst) {
    vi.spyOn(holder.budget, 'subscribe').mockImplementation((listener) => {
      const entry = { listener, unsubscribe: subscribeBudget(listener) }
      budgetSubscriptions.push(entry)
      return () => entry.unsubscribe()
    })
  }
  const records = new Map<string, PendingAppFrame>()
  const crypto = createFakeCrypto({
    pendingKey: { groupID: 'drain:group', incarnation: 1 },
    epoch: 1,
    localDID: 'bob',
    retainedEpochs: 4,
    pending: {
      persistOpened: async (_state, record) => {
        records.set(record.frame.id, record)
      },
      list: async () => [...records.values()],
      complete: async (id) => {
        records.delete(id)
      },
    },
  })
  crypto.setEpoch(2)
  const mux = createHubMux({
    hub,
    sourceWire: createMemorySourceWire(),
    localDID: 'bob',
    retainedIngress: holder,
    networkAllowed: options.pause,
    onReceiveEnded: () => {},
  })
  const topicID = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  const cursors = createMemoryAppCursorStore()
  const baseline = await hub.publish({
    topicID,
    senderDID: 'bob',
    payload: new Uint8Array([0]),
    retain: 'log',
  })
  await cursors.save({ topicID, position: baseline.sequenceID })
  let authority: DrainAuthority = 'open'
  const lane = createAppLane(
    testAppLaneParams({
      mux,
      crypto,
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 3600,
      appCursorStore: cursors,
      groupID: () => 'drain:group',
      groupKey: { groupID: 'drain:group', incarnation: 1 },
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
      appliedEpoch: () => 2,
      drainAuthority: () => authority,
    }),
  )
  const drainView = lane.retentionDrain()
  const initialised = defer<void>()
  const coordinator = createDrainCoordinator({
    mux,
    lane: { heldFrames: lane.heldFrames, retentionDrain: () => drainView },
    crypto,
    relevantProtocols: new Set(['chat']),
    initialised: initialised.promise,
    now: () => Date.now(),
    isAdopted: options.isAdopted,
  })
  if (options.coordinatorFirst) {
    const muxSubscription = budgetSubscriptions[0]
    if (muxSubscription === undefined) throw new Error('Missing mux budget subscription')
    muxSubscription.unsubscribe()
    muxSubscription.unsubscribe = subscribeBudget(muxSubscription.listener)
  }
  const report: EvictionReport = {
    key: { groupID: 'drain:group', incarnation: 1 },
    transition: 'next:commit',
    lifecycleGeneration: 1,
    path: 'received',
    fromEpoch: 2,
    toEpoch: 3,
    removal: false,
    evicted: [1],
  }
  const context = coordinator.context()
  const fenceContext = { startVersion: () => 0 }
  const admit = () => context.admit(report)
  const settle = async () => {
    coordinator.yielded(coordinator.selectCandidate('control', report))
    await vi.waitFor(() => expect(admit()).not.toBeNull())
    const token = admit()
    if (token === null) throw new Error('missing coverage')
    return token
  }
  const authors = new Map<number, ReturnType<typeof createFakeCrypto>>()
  const append = async (epoch = 1, topic = topicID, publisher = 'alice', text = `at ${epoch}`) => {
    let author = authors.get(epoch)
    if (author === undefined) {
      author = createFakeCrypto({ epoch, localDID: 'alice' })
      authors.set(epoch, author)
    }
    const payload = await author.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text } }),
      aad: encodeAppAAD({ topicID: topic, intent: 'log' }),
    })
    const { sequenceID } = await hub.publish({
      topicID: topic,
      senderDID: publisher,
      payload,
      retain: 'log',
    })
    return { topicID: topic, sequenceID, logPosition: sequenceID, senderDID: 'alice', payload }
  }
  if (!options.deferInitialised) {
    initialised.resolve()
    await initialised.promise
  }
  cleanups.push(async () => {
    coordinator.dispose()
    lane.dispose()
    await mux.dispose()
  })
  return {
    hub,
    mux,
    holder,
    lane,
    crypto,
    records,
    topicID,
    cursors,
    drainView,
    report,
    coordinator,
    context,
    admit,
    settle,
    append,
    fenceContext,
    initialised,
    setAuthority: (value: DrainAuthority) => {
      authority = value
    },
  }
}

async function replacementRefetchesAndAdopts(
  f: Awaited<ReturnType<typeof coordinatorFixture>>,
  position: string,
) {
  vi.useRealTimers()
  f.coordinator.dispose()
  f.lane.dispose()
  await f.mux.dispose()
  const fetched: Array<string> = []
  const fetch = f.hub.fetchTopic.bind(f.hub)
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation(async (params) => {
    const result = await fetch(params)
    if (params.topicID === f.topicID)
      fetched.push(...result.messages.map((entry) => entry.sequenceID))
    return result
  })
  const staged = vi.fn()
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    retainedEpochs: 1,
    pending: {
      persistOpened: async (_state, record) => {
        f.records.set(record.frame.id, record)
        staged(record.frame.position)
      },
      list: async () => [...f.records.values()],
      complete: async (id) => {
        f.records.delete(id)
      },
    },
  })
  const secret = new Uint8Array(32).fill(81)
  const seen = vi.fn()
  const replacement = makeMLSPeer(f.hub, 'bob', secret, {
    crypto,
    handlers: { 'chat/posted': seen },
  })
  peers.push(replacement)
  await replacement.peer.replay()
  const author = createMemoryGroupMLS({ recoverySecret: secret })
  author.restoreState(replacement.mls.serializeState())
  for (const epoch of [1, 2]) {
    await publishNextCommit(author, {
      hub: f.hub,
      senderDID: 'alice',
      recoverySecret: secret,
      epoch,
    })
    await replacement.controlWalk.reconcileCommitPrefix()
  }
  await vi.waitFor(() => expect(replacement.mls.epoch()).toBe(3))
  await vi.waitFor(() => expect(seen).toHaveBeenCalledTimes(1))
  expect(fetched).toContain(position)
  expect(staged).toHaveBeenCalledWith(position)
}

test('relevant push between admit and validate aborts and retries', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  f.mux.onInbound(f.topicID, (_message, ack) => ack())
  await f.append()
  await vi.waitFor(() => expect(f.context.validate(token, f.fenceContext)).toBe(false))
  expect(f.records.size).toBe(0)
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(f.records.size).toBe(1))
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
})

test('irrelevant push does not abort: future epoch and unobligated protocol', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  f.mux.onInbound(f.topicID, (_message, ack) => ack())
  f.mux.onInbound('other:protocol', (_message, ack) => ack())
  await f.append(99)
  await f.append(1, 'other:protocol')
  expect(f.context.validate(token, f.fenceContext)).toBe(true)
})

for (const [name, change] of [
  [
    'transition',
    (token: CoverageToken) => {
      token.transition = 'another'
    },
  ],
  [
    'key',
    (token: CoverageToken) => {
      token.key = { ...token.key, incarnation: 2 }
    },
  ],
  [
    'generation',
    (token: CoverageToken) => {
      token.lifecycleGeneration++
    },
  ],
] as const)
  test(`token from another ${name} fails validate`, async () => {
    const f = await coordinatorFixture()
    const token = await f.settle()
    change(token)
    expect(() => f.context.validate(token, f.fenceContext)).not.toThrow()
    expect(f.context.validate(token, f.fenceContext)).toBe(false)
  })

test('receive lane end after admission aborts with observation-lost across backoff retries', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const frame = await f.append()
  vi.useFakeTimers()
  await f.mux.dispose()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  for (const delay of [100, 200, 400]) {
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.admit()).toBeNull()
    expect(f.coordinator.detail()?.topics[0]?.reason).toBe('observation-lost')
    expect(f.records.size).toBe(0)
  }
  await replacementRefetchesAndAdopts(f, frame.sequenceID)
})

for (const once of [false, true])
  test(`${once ? 'one-shot' : 'controlled generic'} observer throw latches until a new peer`, async () => {
    const f = await coordinatorFixture()
    await f.settle()
    let fail = true
    f.mux.observeIngress(() => {
      if (fail) {
        if (once) fail = false
        throw new Error('observer failed')
      }
    })
    const frame = await f.append()
    const abort = new AbortController()
    const fetch = f.mux.fetchTopic({
      topicID: f.topicID,
      after: '000000000001',
      signal: abort.signal,
    })
    abort.abort()
    await fetch.catch(() => {})
    await vi.waitFor(() => expect(f.mux.observing()).toBe(false))
    expect(f.holder.entries()).toHaveLength(1)
    fail = false
    vi.useFakeTimers()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    for (const delay of [100, 200, 400]) {
      await vi.advanceTimersByTimeAsync(delay)
      expect(f.admit()).toBeNull()
      expect(f.records.size).toBe(0)
      expect(f.coordinator.detail()?.topics[0]?.reason).toBe('observation-lost')
    }
    await replacementRefetchesAndAdopts(f, frame.sequenceID)
  })

test('frameEpoch throw latches observation-lost; no token until a new peer', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const epoch = vi.spyOn(f.crypto, 'frameEpoch').mockImplementation(() => {
    throw new Error('decoder failed')
  })
  const frame = await f.append()
  await f.mux.fetchTopic({
    topicID: f.topicID,
    after: '000000000001',
    signal: new AbortController().signal,
  })
  epoch.mockRestore()
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  expect(f.admit()).toBeNull()
  expect(f.holder.entries()).toHaveLength(1)
  vi.useFakeTimers()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  for (const delay of [100, 200, 400]) {
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.admit()).toBeNull()
    expect(f.records.size).toBe(0)
  }
  await replacementRefetchesAndAdopts(f, frame.sequenceID)
})

test('frameEpoch null adds an unknown-epoch occurrence, invalid processing settles on the same peer', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const invalid = await f.hub.publish({
    topicID: f.topicID,
    senderDID: 'alice',
    payload: new Uint8Array([0]),
    retain: 'log',
  })
  await f.mux.fetchTopic({
    topicID: f.topicID,
    after: '000000000001',
    signal: new AbortController().signal,
  })
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  expect(f.mux.observing()).toBe(true)
  const replacement = await f.settle()
  expect(replacement.observationHealth).toBeGreaterThan(token.observationHealth)
  expect(f.records.size).toBe(0)
  expect(invalid.sequenceID).toBeDefined()
})

test('late holder addition refuses a token and keeps a reservation charge after holder release', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const message = await f.append()
  f.holder.add({ topicID: f.topicID, logPosition: message.sequenceID, bytes: message.payload })
  f.holder.release(f.topicID, message.sequenceID)
  expect(f.holder.budget.bytes()).toBeGreaterThan(0)
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  await f.settle()
  expect(f.records.size).toBe(1)
  await vi.waitFor(() => expect(f.holder.budget.bytes()).toBe(0))
})

test('inherited entry that throws again latches the new peer', async () => {
  const f = await coordinatorFixture()
  const message = await f.append()
  f.holder.add({ topicID: f.topicID, logPosition: message.sequenceID, bytes: message.payload })
  vi.spyOn(f.crypto, 'frameEpoch').mockImplementation(() => {
    throw new Error('still broken')
  })
  expect(() => f.admit()).not.toThrow()
  expect(f.admit()).toBeNull()
  expect(f.holder.entries()).toHaveLength(1)
})

for (const authority of ['held', 'unreadable'] as const)
  test(`${authority} authority is rechecked, clearing it resumes`, async () => {
    const f = await coordinatorFixture()
    await f.append()
    f.admit()
    const fetched = vi.spyOn(f.mux, 'fetchTopic')
    f.setAuthority(authority)
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.waitFor(() => expect(f.coordinator.detail()?.attempts).toBeGreaterThan(0))
    expect(f.records.size).toBe(0)
    expect(f.admit()).toBeNull()
    if (authority === 'held') {
      expect(fetched).not.toHaveBeenCalled()
      expect(f.coordinator.detail()?.topics[0]?.reason).toBe('held')
    } else {
      await vi.waitFor(() =>
        expect(f.coordinator.detail()?.topics[0]?.reason).toBe('source-unreadable'),
      )
      const count = fetched.mock.calls.length
      f.coordinator.retryNow()
      await vi.waitFor(() => expect(fetched.mock.calls.length).toBeGreaterThan(count))
    }
    f.setAuthority('open')
    f.coordinator.retryNow()
    await vi.waitFor(() => expect(f.records.size).toBe(1))
    await vi.waitFor(() => expect(f.admit()).not.toBeNull())
  })

test('late stalled response after later settlement cannot repopulate a released obligation', async () => {
  vi.useFakeTimers()
  const reservation = createDrainReservation({ softBudget: 100, frameBytes: 1 })
  const obligation: Obligation = {
    key: { groupID: 'released', incarnation: 1 },
    lifecycleGeneration: 1,
    transition: 'release',
    protocol: 'chat',
    segmentAnchorEpoch: 1,
    topicID: 'released:topic',
    evicted: [1],
    occurrences: new Map(),
  }
  reservation.open([], [])
  const response = defer<HubFetchTopicResult>()
  const attempt = runDrainAttempt({
    obligation,
    reservation,
    frontier: null,
    deadlineMs: 10,
    budget: { pages: 1 },
    fetch: () => response.promise,
    classify: () => 'evicted',
    stage: async () => 'staged',
  })
  await vi.advanceTimersByTimeAsync(10)
  expect((await attempt).kind).toBe('failed')
  reservation.releaseObligation(obligation)
  const fresh = reservation.state(obligation)
  expect(fresh.prefixUnknown).toBe(false)
  response.resolve({
    head: '001',
    oldest: '001',
    gap: false,
    messages: [
      {
        topicID: obligation.topicID,
        sequenceID: '001',
        senderDID: 'alice',
        payload: new Uint8Array([1]),
      },
    ],
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(obligation.occurrences.size).toBe(0)
  expect(fresh.retained()).toEqual([])
  reservation.close()
  reservation.open([], [])
  expect(reservation.state(obligation).retained()).toEqual([])
  reservation.close()
})

test('budget slices with progress drain more than four pages of 21 frames before 100 ms', async () => {
  const f = await coordinatorFixture()
  for (let index = 0; index < 105; index++) await f.append(1, f.topicID, 'alice', `frame ${index}`)
  vi.useFakeTimers()
  const start = Date.now()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.records.size).toBeGreaterThan(0)
  await vi.advanceTimersByTimeAsync(99)
  expect(f.records.size).toBe(105)
  expect(f.coordinator.detail()).toBeNull()
  expect(f.admit()).not.toBeNull()
  expect(Date.now() - start).toBeLessThan(100)
})

test('budget exhaustion without progress backs off instead of looping', async () => {
  const f = await coordinatorFixture()
  const attempt = vi.spyOn(traversalModule, 'runDrainAttempt').mockResolvedValue({
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000001',
    prefixUnknown: false,
  })
  vi.useFakeTimers()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  expect(attempt).toHaveBeenCalledTimes(1)
  expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + 100)
  await vi.advanceTimersByTimeAsync(99)
  expect(attempt).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(attempt).toHaveBeenCalledTimes(2)
  expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + 200)
})

test('progressing budget slices reset the failure backoff to 100 ms', async () => {
  const f = await coordinatorFixture()
  const attempt = vi
    .spyOn(traversalModule, 'runDrainAttempt')
    .mockResolvedValueOnce({ kind: 'failed', reason: 'fetch-failed', prefixUnknown: false })
    .mockResolvedValueOnce({ kind: 'failed', reason: 'fetch-failed', prefixUnknown: false })
    .mockResolvedValueOnce({
      kind: 'continue',
      reason: 'budget',
      frontier: '000000000002',
      prefixUnknown: false,
    })
    .mockResolvedValue({ kind: 'failed', reason: 'fetch-failed', prefixUnknown: false })
  vi.useFakeTimers()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(300)
  expect(attempt).toHaveBeenCalledTimes(3)
  expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now())
  await vi.advanceTimersByTimeAsync(1)
  expect(attempt).toHaveBeenCalledTimes(4)
  expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + 100)
})

test.each([false, true])(
  'observation resumes after an inherited delivery pull settles and wakes the drain without advancing time (coordinator first: %s)',
  async (coordinatorFirst) => {
    const f = await coordinatorFixture({ coordinatorFirst })
    await f.append()
    const response = defer<HubFetchTopicResult>()
    const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => response.promise)
    const pull = f.mux.fetchTopic({
      topicID: f.topicID,
      limit: 100,
      signal: new AbortController().signal,
    })
    expect(f.mux.outstandingAppRequests().map((request) => request.limit)).toEqual([100])
    expect(f.holder.budget.bytes()).toBe(0)
    vi.useFakeTimers()
    const now = Date.now()
    const health = f.mux.observationHealth()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.holder.budget.bytes()).toBe(78_643_200)
    expect(f.mux.observing()).toBe(false)
    expect(f.coordinator.detail()?.topics[0]?.reason).toBe('fetch-capacity')
    expect(f.coordinator.detail()?.nextRetryAt).toBe(now + 100)
    expect(f.records.size).toBe(0)
    expect(f.admit()).toBeNull()

    response.resolve({ messages: [], head: null, oldest: null, gap: false })
    await pull
    expect(f.mux.observing()).toBe(true)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.records.size).toBe(1)
    expect(f.admit()).not.toBeNull()
    expect(f.coordinator.detail()).toBeNull()
    expect(fetch).toHaveBeenCalledTimes(2)
    expect(f.mux.observationHealth()).toBe(health + 1)
    expect(Date.now()).toBe(now)
  },
)

test('observation resume during a returning capacity refusal wakes before its reason is recorded', async () => {
  const f = await coordinatorFixture()
  await f.append()
  const response = defer<HubFetchTopicResult>()
  vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => response.promise)
  const pull = f.mux.fetchTopic({
    topicID: f.topicID,
    limit: 100,
    signal: new AbortController().signal,
  })
  const returning = defer<void>()
  const attempt = traversalModule.runDrainAttempt
  vi.spyOn(traversalModule, 'runDrainAttempt').mockImplementationOnce(async (params) => {
    const result = await attempt(params)
    expect(result).toMatchObject({ kind: 'continue', reason: 'fetch-capacity' })
    await returning.promise
    return result
  })
  vi.useFakeTimers()
  const now = Date.now()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.mux.observing()).toBe(false)
  response.resolve({ messages: [], head: null, oldest: null, gap: false })
  await pull
  expect(f.mux.observing()).toBe(true)
  returning.resolve()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.records.size).toBe(1)
  expect(f.admit()).not.toBeNull()
  expect(f.coordinator.detail()).toBeNull()
  expect(Date.now()).toBe(now)
})

async function confirmationDrainFixture(safetySubscription: 'changed' | 'hold' = 'changed') {
  const hub = new DurableFakeHub()
  const secret = new Uint8Array(32).fill(193)
  const records = new Map<string, PendingAppFrame>()
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'alice',
    retainedEpochs: 1,
    pending: {
      persistOpened: async (_state, record) => {
        records.set(record.frame.id, record)
      },
      list: async () => [...records.values()],
      complete: async (id) => {
        records.delete(id)
      },
    },
  })
  const create = vi.spyOn(coordinatorModule, 'createDrainCoordinator')
  const createLane = vi.spyOn(laneModule, 'createAppLane')
  let safetyChanged: (reason: 'fork-halted' | null) => void = () => {}
  const createMLS = memoryMLSModule.createMemoryGroupMLS
  const mlsFactory = vi
    .spyOn(memoryMLSModule, 'createMemoryGroupMLS')
    .mockImplementationOnce((options) =>
      createMLS({
        ...options,
        ...(safetySubscription === 'changed'
          ? {
              onSafetyChanged: (listener) => {
                safetyChanged = listener
                return () => {
                  safetyChanged = () => {}
                }
              },
            }
          : {
              onSafetyHold: (listener) => {
                safetyChanged = (reason) => {
                  if (reason !== null) listener(reason)
                }
                return () => {
                  safetyChanged = () => {}
                }
              },
            }),
      }),
    )
  const alice = makeMLSPeer(hub, 'alice', secret, {
    crypto,
    members: ['alice', 'bob'],
    handlers: { 'chat/posted': async () => {} },
    recovery: { getDelayMs: () => 0 },
  })
  peers.push(alice)
  mlsFactory.mockRestore()
  const mux = create.mock.calls[0]?.[0].mux
  if (mux === undefined) throw new Error('Missing confirmation mux')
  const coordinator = create.mock.results[0]?.value as ReturnType<typeof createDrainCoordinator>
  create.mockRestore()
  const lane = createLane.mock.results[0]?.value as ReturnType<typeof createAppLane>
  createLane.mockRestore()
  const listeners = new Set<() => void>()
  const onSettled = coordinator.onSettled
  const subscriptions = vi.spyOn(coordinator, 'onSettled').mockImplementation((listener) => {
    listeners.add(listener)
    const unsubscribe = onSettled(listener)
    return () => {
      listeners.delete(listener)
      unsubscribe()
    }
  })
  const bob = createMemoryGroupMLS({
    epoch: 1,
    recoverySecret: secret,
    localDID: 'bob',
    members: ['alice', 'bob'],
  })
  const author = createMemoryGroupMLS({
    epoch: 1,
    recoverySecret: secret,
    members: ['alice', 'bob'],
  })
  await alice.peer.replay()
  const applied = await publishNextCommit(author, {
    hub,
    recoverySecret: secret,
    senderDID: 'bob',
    epoch: 1,
    external: true,
  })
  await alice.peer.resync()
  bob.restoreState(author.serializeState())
  const nativeTimeout = globalThis.setTimeout
  vi.useFakeTimers({
    toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    shouldClearNativeTimers: true,
  })
  const timedTimeout = globalThis.setTimeout
  vi.stubGlobal(
    'setTimeout',
    vi
      .fn(timedTimeout)
      .mockImplementation((callback, delay, ...args) =>
        delay === 0
          ? nativeTimeout(callback, delay, ...args)
          : timedTimeout(callback, delay, ...args),
      ),
  )
  const received = new Set<string>()
  mux.onInbound(rendezvousTopic(secret), (message, ack) => {
    received.add(message.sequenceID)
    ack()
  })
  const response = defer<HubFetchTopicResult>()
  const topicID = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  const fetch = hub.fetchTopic.bind(hub)
  let held = false
  let released = false
  vi.spyOn(hub, 'fetchTopic').mockImplementation((params) => {
    if (!held && params.topicID === topicID && coordinator.detail() !== null) {
      held = true
      return response.promise
    }
    if (!released && params.topicID === topicID && coordinator.detail() !== null) {
      return Promise.reject(new Error('retained log still unavailable'))
    }
    return fetch(params)
  })
  const external = await publishNextCommit(author, {
    hub,
    recoverySecret: secret,
    senderDID: 'bob',
    epoch: 2,
    external: true,
  })
  const validate = vi.spyOn(alice.mls, 'validateRecoveryCommit')
  const seal = vi.spyOn(alice.mls, 'sealRecoveryVerdict')
  const verified = vi.spyOn(alice.mls, 'verifyRecoveryConfirmation')
  const confirmation = async (requestID: string, target = external) => {
    const { request } = await bob.createRecoveryRequest({ requestID })
    const payload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryConfirmRequest,
      payload: await encodeSignedRecoveryConfirmation(bob, {
        requestID,
        request,
        position: target.sequenceID,
        commitDigest: publishedCommitDigest(hub, target.sequenceID),
        commit: publishedCommitBytes(hub, target.sequenceID),
      }),
    })
    return async () => {
      const receipt = await hub.publish({
        senderDID: 'bob',
        topicID: rendezvousTopic(secret),
        payload,
      })
      await drainUntil(() => received.has(receipt.sequenceID), 'confirmation received')
    }
  }
  const verdicts = () =>
    hub.published
      .filter((message) => message.topicID === rendezvousTopic(secret))
      .map((message) => decodeHandshakeFrame(message.payload))
      .filter((frame) => frame.kind === HANDSHAKE_KIND.recoveryVerdict)
      .map((frame) => decodeRecoveryVerdict(frame.payload))
  const release = () => {
    released = true
    response.resolve({ messages: [], head: null, oldest: null, gap: false })
  }
  const parked = () => listeners.size
  return {
    alice,
    applied,
    external,
    coordinator,
    lane,
    confirmation,
    seal,
    validate,
    verified,
    verdicts,
    release,
    parked,
    subscriptions,
    safetyChanged,
  }
}

test('a confirmation received during a retention yield answers after adoption without another request', async () => {
  const f = await confirmationDrainFixture()
  const requestID = 'confirmation:retention-yield'
  await (await f.confirmation(requestID))()
  await drainUntil(() => f.parked() === 1, 'confirmation parked')
  const now = Date.now()
  f.release()
  await drainUntil(() => f.seal.mock.calls.length > 0, 'confirmation seal without host action')
  expect(f.seal).toHaveBeenCalledTimes(1)
  expect(f.seal.mock.calls[0]?.[0].verdict).toMatchObject({
    requestID,
    verdict: 'confirmed',
    position: f.external.sequenceID,
  })
  await drainUntil(() => f.verdicts().length > 0, 'confirmation verdict')
  expect(f.verdicts().map((verdict) => verdict.requestID)).toEqual([requestID])
  expect(Date.now()).toBe(now)
})

test('confirmation resends coalesce while an already-applied request is answered during a long drain', async () => {
  const f = await confirmationDrainFixture()
  const resend = await f.confirmation('confirmation:resend')
  await resend()
  await drainUntil(() => f.parked() === 1, 'first confirmation parked')
  for (let i = 0; i < 10; i++) await resend()
  const immediateID = 'confirmation:already-applied'
  await (await f.confirmation(immediateID, f.applied))()
  await drainUntil(
    () => f.parked() > 1 || f.verdicts().some((verdict) => verdict.requestID === immediateID),
    'resends processed',
  )
  await vi.advanceTimersByTimeAsync(0)
  expect(f.parked(), 'resends share one continuation').toBe(1)
  await drainUntil(
    () => f.verdicts().some((verdict) => verdict.requestID === immediateID),
    'already-applied confirmation',
  )
  expect(f.seal.mock.calls.map(([params]) => params.verdict.requestID)).toEqual([immediateID])
  f.release()
  await drainUntil(() => f.verdicts().length >= 2, 'coalesced confirmation')
  expect(f.verdicts().map((verdict) => verdict.requestID)).toEqual([
    immediateID,
    'confirmation:resend',
  ])
})

test('deferred confirmations have a separate eight-waiter cap and leave admission available', async () => {
  const f = await confirmationDrainFixture()
  for (let index = 0; index < 8; index++) {
    await (await f.confirmation(`confirmation:bounded:${index}`))()
    await drainUntil(() => f.parked() === index + 1, 'distinct confirmation parked')
  }
  await (await f.confirmation('confirmation:overflow'))()
  const immediateID = 'confirmation:capacity-available'
  await (await f.confirmation(immediateID, f.applied))()
  await drainUntil(
    () => f.verdicts().some((verdict) => verdict.requestID === immediateID),
    'admission remains available',
  )
  expect(f.parked(), 'the ninth distinct waiter is refused').toBe(8)
  await f.alice.peer.dispose()
  expect(f.parked()).toBe(0)
  f.release()
  expect(f.seal.mock.calls.map(([params]) => params.verdict.requestID)).toEqual([immediateID])
})

test('resumed confirmations re-enter admission before sealing their replies', async () => {
  const f = await confirmationDrainFixture()
  for (let index = 0; index < 8; index++) {
    await (await f.confirmation(`confirmation:resume:${index}`))()
    await drainUntil(() => f.parked() === index + 1, 'distinct confirmation parked')
  }
  f.seal.mockRestore()
  const sealVerdict = f.alice.mls.sealRecoveryVerdict.bind(f.alice.mls)
  const gate = defer<void>()
  const seal = vi.spyOn(f.alice.mls, 'sealRecoveryVerdict').mockImplementation(async (params) => {
    await gate.promise
    return sealVerdict(params)
  })
  try {
    f.release()
    await drainUntil(() => seal.mock.calls.length === 8, 'resumed confirmations sealing')
    expect(f.parked()).toBe(0)
    for (let index = 0; index < 8; index++) {
      await (await f.confirmation(`confirmation:during-seal:${index}`))()
    }
    await vi.advanceTimersByTimeAsync(0)
    expect(
      f.verified,
      'resumed replies occupy the eight active admission slots',
    ).toHaveBeenCalledTimes(8)
    expect(seal).toHaveBeenCalledTimes(8)
  } finally {
    gate.resolve()
  }
  await drainUntil(() => f.verdicts().length === 8, 'bounded resumed verdicts')
})

test('deferred confirmations expire at the recovery deadline without answering after adoption', async () => {
  const f = await confirmationDrainFixture()
  const resend = await f.confirmation('confirmation:expired')
  await resend()
  await drainUntil(() => f.parked() === 1, 'confirmation parked')
  await vi.advanceTimersByTimeAsync(29_999)
  expect(f.parked()).toBe(1)
  expect(f.seal).not.toHaveBeenCalled()
  const before = f.verified.mock.calls.length
  await resend()
  await vi.advanceTimersByTimeAsync(0)
  expect(f.verified.mock.calls.length, 'an exact resend joins before admission').toBe(before)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.parked(), 'deadline releases the continuation').toBe(0)
  f.release()
  f.coordinator.retryNow()
  await drainUntil(
    async () =>
      (await f.alice.control.load()).responses.some(
        (response) => response.position === f.external.sequenceID,
      ),
    'adoption after expiry',
  )
  expect(f.seal).not.toHaveBeenCalled()
  expect(f.verdicts()).toEqual([])
})

test('dispose while a confirmation is waiting releases its subscriptions without answering', async () => {
  const f = await confirmationDrainFixture()
  await (await f.confirmation('confirmation:dispose'))()
  await drainUntil(() => f.parked() === 1, 'confirmation parked')
  await f.alice.peer.dispose()
  expect(f.parked()).toBe(0)
  f.release()
  await f.alice.peer.drained()
  expect(f.seal).not.toHaveBeenCalled()
  expect(f.verdicts()).toEqual([])
})

test.each(['close', 'cancel', 'hold', 'legacy-hold'] as const)(
  'a deferred confirmation wakes on drain %s without answering',
  async (change) => {
    const f = await confirmationDrainFixture(change === 'legacy-hold' ? 'hold' : 'changed')
    await (await f.confirmation(`confirmation:${change}`))()
    await drainUntil(() => f.parked() === 1, 'confirmation parked')
    if (change === 'close') {
      f.lane.stopOpening()
      f.coordinator.retryNow()
    } else if (change === 'cancel') f.coordinator.dispose()
    else f.safetyChanged('fork-halted')
    await vi.advanceTimersByTimeAsync(0)
    expect(f.parked(), 'authority changes release the continuation').toBe(0)
    expect(f.seal).not.toHaveBeenCalled()
    f.release()
  },
)

test('an adopted confirmation does not wait for a later unrelated drain', async () => {
  const f = await confirmationDrainFixture()
  await (await f.confirmation('confirmation:specific-record'))()
  await drainUntil(() => f.parked() === 1, 'confirmation parked')
  const pending = f.coordinator.detail()
  expect(pending).not.toBeNull()
  f.coordinator.onSettled(() => {
    vi.spyOn(f.coordinator, 'detail').mockReturnValue(pending)
  })
  f.release()
  await drainUntil(
    () => f.seal.mock.calls.length > 0 || f.subscriptions.mock.calls.length > 2,
    'confirmation resumed',
  )
  expect(f.seal, 'the awaited record is already applied').toHaveBeenCalledTimes(1)
  expect(f.seal.mock.calls[0]?.[0].verdict.position).toBe(f.external.sequenceID)
})

test('backoff schedule is 100, 200, 400 … 15000 and duplicate yields coalesce', async () => {
  const f = await coordinatorFixture()
  await f.mux.dispose()
  vi.useFakeTimers()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  for (const delay of [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000]) {
    const before = f.coordinator.detail()?.attempts
    expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + delay)
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    expect(f.coordinator.detail()?.attempts).toBe(before)
    await vi.advanceTimersByTimeAsync(delay)
    expect(f.coordinator.detail()?.attempts).toBe((before ?? 0) + 1)
    expect(f.admit()).toBeNull()
  }
})

test.each(['idle', 'running'] as const)(
  'ceiling reports fetch-capacity, never bypasses it and wakes when a slot settles while %s',
  async (state) => {
    const f = await coordinatorFixture()
    await f.settle()
    vi.useFakeTimers()
    const outstanding: Array<Promise<unknown>> = []
    const gate = defer<HubFetchTopicResult>()
    const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementation(() => gate.promise)
    for (let index = 0; index < 4; index++) {
      const controller = new AbortController()
      const task = f.mux.fetchTopic({ topicID: f.topicID, limit: 1, signal: controller.signal })
      outstanding.push(task.catch(() => {}))
      controller.abort()
    }
    const entry = await f.append()
    f.holder.add({ topicID: f.topicID, logPosition: entry.sequenceID, bytes: entry.payload })
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.coordinator.detail()?.topics[0]?.reason).toBe('fetch-capacity')
    expect(f.mux.outstandingAppRequests()).toHaveLength(4)
    f.coordinator.retryNow()
    expect(f.mux.outstandingAppRequests()).toHaveLength(4)
    if (state === 'idle') await vi.advanceTimersByTimeAsync(0)
    const now = Date.now()
    fetch.mockRestore()
    gate.resolve({ messages: [], head: null, oldest: null, gap: false })
    await Promise.all(outstanding)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.admit()).not.toBeNull()
    expect(f.records.size).toBe(1)
    expect(Date.now()).toBe(now)
  },
)

test('networking pause between admit and submit aborts; no token while paused, resume adopts', async () => {
  let allowed = true
  const f = await coordinatorFixture({ pause: () => allowed })
  const token = await f.settle()
  allowed = false
  f.mux.resume()
  await f.append()
  await vi.waitFor(() => expect(f.context.validate(token, f.fenceContext)).toBe(false))
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  expect(f.admit()).toBeNull()
  expect(f.records.size).toBe(0)
  allowed = true
  f.mux.resume()
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.records.size).toBe(1))
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
})

test('terminal removal closes obligations, discards late results and keeps staged plaintext', async () => {
  const f = await coordinatorFixture()
  await f.append()
  await f.settle()
  expect(f.records.size).toBe(1)
  const before = [...f.records.keys()]
  const stage = vi.spyOn(f.drainView, 'stage')
  const frame = await f.append(1, f.topicID, 'bob')
  f.report.transition = 'terminal:pending'
  const response = defer<HubFetchTopicResult>()
  const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => response.promise)
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
  f.setAuthority('closed')
  expect(f.admit()).toBeNull()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  f.coordinator.retryNow()
  response.resolve({
    messages: [frame],
    head: frame.sequenceID,
    oldest: frame.sequenceID,
    gap: false,
  })
  await vi.waitFor(() => expect(f.mux.outstandingAppRequests()).toHaveLength(0))
  await vi.waitFor(() => expect(f.coordinator.detail()).toBeNull())
  expect(stage).not.toHaveBeenCalled()
  expect(f.holder.entries()).toEqual([])
  await vi.waitFor(() => expect(f.holder.budget.bytes()).toBe(0))
  expect([...f.records.keys()]).toEqual(before)
})

test('late response from a disposed predecessor invalidates replacement coverage and survives pruning', async () => {
  const a = await coordinatorFixture()
  await a.settle()
  const frame = await a.append(1, a.topicID, 'bob')
  const response = defer<HubFetchTopicResult>()
  vi.spyOn(a.hub, 'fetchTopic').mockImplementation(() => response.promise)
  const controller = new AbortController()
  const request = a.mux.fetchTopic({ topicID: a.topicID, limit: 1, signal: controller.signal })
  controller.abort()
  await request.catch(() => {})
  a.coordinator.dispose()
  await a.mux.dispose()
  const b = await coordinatorFixture({ holder: a.holder })
  const token = await b.settle()
  response.resolve({
    messages: [frame],
    head: frame.sequenceID,
    oldest: frame.sequenceID,
    gap: false,
  })
  await vi.waitFor(() => expect(b.holder.entries()).toHaveLength(1))
  expect(b.context.validate(token, b.fenceContext)).toBe(false)
  b.coordinator.yielded(b.coordinator.selectCandidate('control', b.report))
  await vi.waitFor(() => expect(b.records.size).toBe(1))
  await vi.waitFor(() => expect(b.holder.entries().map((entry) => entry.logPosition)).toEqual([]))
  await vi.waitFor(() => expect(b.admit()).not.toBeNull())
})

test('aggregate intake stays bounded across three replacements and resumes when predecessors settle', async () => {
  const holder = createRetainedIngress()
  const requests = []
  const budget = holder.budget
  let total = 0
  for (let replacement = 0; replacement < 3; replacement++) {
    const owner = {}
    budget.open({
      owner,
      softBudget: 16 * 1024 * 1024,
      frameBytes: 786432,
      inherited: [],
      inventoryBytes: [],
    })
    for (;;) {
      const request = budget.reserve()
      if (request === null) break
      requests.push(request)
      total += request.limit * 786432
      expect(total, 'every reservation stays within the shared request budget').toBeLessThanOrEqual(
        16 * 1024 * 1024 + 786432,
      )
    }
    expect(budget.reserve()).toBeNull()
    expect(total).toBeLessThanOrEqual(16 * 1024 * 1024 + 786432)
    budget.close(owner)
  }
  for (const request of requests) request.release(0)
  expect(budget.bytes()).toBe(0)
  expect(budget.reserve(1)).not.toBeNull()
})

test('irrelevant inherited arrival still refuses the retained-ingress durable fence', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const frame = await f.append(99)
  f.holder.add({ topicID: f.topicID, logPosition: frame.sequenceID, bytes: frame.payload })
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
})

test('authenticated self frames settle without adding handler records behind a paused earlier handler', async () => {
  const f = await coordinatorFixture()
  const payload = await createFakeCrypto({ epoch: 1, localDID: 'bob' }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'own' } }),
    aad: encodeAppAAD({ topicID: f.topicID, intent: 'log' }),
  })
  await f.hub.publish({ topicID: f.topicID, senderDID: 'alice', payload, retain: 'log' })
  await f.settle()
  expect(f.records.size).toBe(0)
})

test('the coordinator replaces every interim admission and retained ingress crosses the boundary as data', () => {
  expect(existsSync(new URL('../src/interim-admission.ts', import.meta.url))).toBe(false)
  expect(readFileSync(new URL('../src/peer.ts', import.meta.url), 'utf8')).not.toContain(
    'createInterimAdmission',
  )
  const holder = createRetainedIngress()
  const boundary = createHostBoundary()
  const host = wrapPeerHost(boundary, { retainedIngress: holder })
  expect(peerHostFields.retainedIngress).toBe('data')
  expect(host.retainedIngress).toBe(holder)
  boundary.close()
  expect(host.retainedIngress.version()).toBe(0)
})

test('a resumed observer still invalidates tokens from before the pause by health generation', async () => {
  let allowed = true
  const f = await coordinatorFixture({ pause: () => allowed })
  const token = await f.settle()
  allowed = false
  f.mux.resume()
  await f.append(99)
  await vi.waitFor(() => expect(f.mux.observing()).toBe(false))
  allowed = true
  f.mux.resume()
  await vi.waitFor(() => expect(f.mux.observing()).toBe(true))
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
  expect(f.admit()).toBeNull()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
})

test('the drain waits on initialised while ready can remain pending', async () => {
  const f = await coordinatorFixture({ deferInitialised: true })
  const fetched = vi.spyOn(f.mux, 'fetchTopic')
  await f.append()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  f.coordinator.retryNow()
  await Promise.resolve()
  expect(f.coordinator.detail()?.attempts).toBe(0)
  expect(fetched).not.toHaveBeenCalled()
  f.initialised.resolve()
  await vi.waitFor(() => expect(f.records.size).toBe(1))
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
})

test('a hold acquired during fetch prevents staging until it clears', async () => {
  const f = await coordinatorFixture()
  const frame = await f.append()
  const response = defer<HubFetchTopicResult>()
  const fetch = vi.spyOn(f.hub, 'fetchTopic').mockImplementationOnce(() => response.promise)
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(fetch).toHaveBeenCalled())
  f.setAuthority('held')
  response.resolve({
    messages: [frame],
    head: frame.sequenceID,
    oldest: frame.sequenceID,
    gap: false,
  })
  await vi.waitFor(() => expect(f.coordinator.detail()?.nextRetryAt).not.toBeNull())
  expect(f.records.size).toBe(0)
  expect(f.admit()).toBeNull()
  expect(f.coordinator.detail()?.topics[0]?.reason).toBe('held')
  f.setAuthority('open')
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.records.size).toBe(1))
})

test('a hard control or safety hold prevents fetching an empty local inventory', async () => {
  const f = await coordinatorFixture()
  const fetched = vi.spyOn(f.mux, 'fetchTopic')
  f.setAuthority('held')
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(f.coordinator.detail()?.nextRetryAt).toBeTypeOf('number'))
  expect(fetched).not.toHaveBeenCalled()
  expect(f.admit()).toBeNull()
})

test('intake accounting computes each frame ID once across holder and obligation ownership', async () => {
  const hash = vi.spyOn(laneModule, 'frameID')
  const budget = createIntakeBudget()
  const owner = {}
  const entry = {
    topicID: 'cached:topic',
    logPosition: '001',
    bytes: new Uint8Array([1]),
    epoch: 1,
  }
  const settled = defer<void>()
  budget.open({ owner, softBudget: 100, frameBytes: 1, inherited: [], inventoryBytes: [] })
  budget.charge(1, entry)
  budget.retain({ ...entry, settled: settled.promise }, owner)
  const state = budget.obligationState('cached')
  state.retain(entry)
  budget.release(1, { ...entry })
  state.settle({ ...entry })
  budget.releaseObligation('cached')
  settled.resolve()
  await settled.promise
  budget.close(owner)
  expect(hash).toHaveBeenCalledTimes(1)
})

test('a token with another group ID fails validation', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  token.key = { ...token.key, groupID: 'different:group' }
  expect(f.context.validate(token, f.fenceContext)).toBe(false)
})

test('proven durable opens satisfy coverage while the pending reload remains unavailable', async () => {
  const f = await coordinatorFixture()
  await f.append()
  const pending = f.crypto.pending
  if (pending === undefined) throw new Error('Missing pending store')
  vi.spyOn(pending, 'list').mockRejectedValue(new Error('Reload offline'))
  await expect(f.lane.deliver()).rejects.toMatchObject({ name: 'AppFrameStorageError' })
  expect(f.records.size).toBe(1)
  await f.settle()
  expect(f.admit()).not.toBeNull()
  expect(f.records.size).toBe(1)
})

test('ingress registers saved-only segments without scanning every eligible pending record', async () => {
  const f = await coordinatorFixture()
  const oldTopic = 'saved:old:topic'
  const frame = {
    groupID: f.report.key.groupID,
    incarnation: 1,
    protocol: 'chat',
    segment: 0,
    topicID: oldTopic,
    position: 'old:001',
  }
  const payload = await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
    bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'older' } }),
    aad: encodeAppAAD({ topicID: oldTopic, intent: 'log' }),
  })
  await f.crypto.unwrap({
    bytes: payload,
    expectedAAD: encodeAppAAD({ topicID: oldTopic, intent: 'log' }),
    frame: { ...frame, id: laneModule.frameID(oldTopic, payload) },
  })
  const record = [...f.records.values()][0]
  if (record === undefined || f.crypto.pending === undefined)
    throw new Error('Missing saved record')
  const complete = defer<void>()
  const completing = vi
    .spyOn(f.crypto.pending, 'complete')
    .mockImplementation(async () => complete.promise)
  try {
    await f.lane.restore([record])
    const walk = f.lane.deliveryWalk()
    walk.traversed(oldTopic, record.frame.position)
    walk.fetched(oldTopic, record.frame.position)
    f.lane.retryDelivery()
    await vi.waitFor(() => expect(completing).toHaveBeenCalled())
    const eligible = vi.spyOn(walk, 'eligible')
    f.mux.onInbound(f.topicID, (_message, ack) => ack())
    await f.append(99)
    await vi.waitFor(() => expect(f.mux.observing()).toBe(true))
    expect(eligible).not.toHaveBeenCalled()
  } finally {
    complete.resolve()
  }
})

test('a replacement cannot bypass remaining intake debt before opening its own reservation', () => {
  const budget = createIntakeBudget()
  const owner = {}
  budget.open({
    owner,
    softBudget: 16 * 1024 * 1024,
    frameBytes: 786432,
    inherited: [],
    inventoryBytes: [],
  })
  const predecessor = budget.reserve()
  expect(predecessor?.limit).toBe(21)
  budget.close(owner)
  const successor = budget.reserve(100)
  expect(successor?.limit).toBe(1)
  expect(budget.reserve()).toBeNull()
  expect(budget.bytes()).toBeLessThanOrEqual(16 * 1024 * 1024 + 786432)
  predecessor?.release(0)
  successor?.release(0)
  expect(budget.bytes()).toBe(0)
})

test('retained obligation bytes remain charged between replacement reservations', async () => {
  const budget = createIntakeBudget()
  const owner = {}
  budget.open({ owner, softBudget: 100, frameBytes: 1, inherited: [], inventoryBytes: [] })
  const state = budget.obligationState('replacement:held')
  state.retain({
    topicID: 'retained:topic',
    logPosition: '001',
    bytes: new Uint8Array(99),
    epoch: 1,
  })
  budget.close(owner)
  expect(budget.bytes()).toBe(99)
  const request = budget.reserve()
  expect(request?.limit).toBe(1)
  expect(budget.reserve()).toBeNull()
  budget.releaseObligation('replacement:held')
  request?.release(0)
  await Promise.resolve()
  expect(budget.bytes()).toBe(0)
})

test('a post-open pending reload failure stays pending and retries the proven record without reopening', async () => {
  const f = await coordinatorFixture()
  await f.append()
  const pending = f.crypto.pending
  if (pending === undefined) throw new Error('Missing pending store')
  const list = pending.list
  let fail = true
  vi.spyOn(pending, 'list').mockImplementation(async () => {
    if (f.records.size > 0 && fail) throw new Error('Reload unavailable after commit')
    return list()
  })
  const unwrap = vi.spyOn(f.crypto, 'unwrap')
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() => expect(f.records.size).toBe(1))
  await vi.waitFor(() => expect(f.coordinator.detail()?.topics[0]?.reason).toBe('storage-failed'))
  expect(f.admit()).toBeNull()
  fail = false
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
  expect(unwrap).toHaveBeenCalledTimes(1)
  expect(f.lane.pendingRecords()).toHaveLength(1)
})

test('a new ingress attempt preserves prefix-unknown after releasing the prior attempt state', async () => {
  const f = await coordinatorFixture()
  const load = f.cursors.load
  vi.spyOn(f.cursors, 'load')
    .mockImplementationOnce(async () => null)
    .mockImplementation(load)
  const attempts = vi.spyOn(traversalModule, 'runDrainAttempt')
  await f.settle()
  const first = attempts.mock.results.at(-1)
  expect(first?.type).toBe('return')
  if (first?.type !== 'return') throw new Error('Missing first attempt')
  expect((await first.value).prefixUnknown).toBe(true)
  await f.append()
  await f.settle()
  const last = attempts.mock.results.at(-1)
  if (last?.type !== 'return') throw new Error('Missing refreshed attempt')
  expect((await last.value).prefixUnknown).toBe(true)
})

test('an unreadable source keeps its obligation pending even after an earlier coverage proof', async () => {
  const f = await coordinatorFixture()
  await f.settle()
  f.setAuthority('unreadable')
  expect(f.admit()).toBeNull()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.waitFor(() =>
    expect(f.coordinator.detail()?.topics[0]?.reason).toBe('source-unreadable'),
  )
  f.setAuthority('open')
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.admit()).not.toBeNull())
})

test('recovery in flight keeps fetching and staging outside the commit queue', async () => {
  const createLane = laneModule.createAppLane
  vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) =>
    createLane({ ...params, scheduleDrain: async () => {} }),
  )
  const hub = new DurableFakeHub()
  const secret = new Uint8Array(32).fill(87)
  let coordinator: ReturnType<typeof createDrainCoordinator> | undefined
  const create = coordinatorModule.createDrainCoordinator
  vi.spyOn(coordinatorModule, 'createDrainCoordinator').mockImplementation((params) => {
    coordinator = create(params)
    return coordinator
  })
  const member = makeMLSPeer(hub, 'bob', secret, { handlers: { 'chat/posted': async () => {} } })
  peers.push(member)
  await member.peer.replay()
  const release = defer<void>()
  const request = member.mls.createRecoveryRequest
  const creating = vi
    .spyOn(member.mls, 'createRecoveryRequest')
    .mockImplementation(async (params) => {
      await release.promise
      return request(params)
    })
  let settled = false
  const recovering = member.peer.recover().finally(() => {
    settled = true
  })
  void recovering.catch(() => {})
  try {
    await vi.waitFor(() => expect(creating).toHaveBeenCalled())
    hub.detach('bob')
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const fetched = vi.spyOn(hub, 'fetchTopic')
    await hub.publish({
      topicID,
      senderDID: 'alice',
      retain: 'log',
      payload: await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'while recovering' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
      }),
    })
    if (coordinator === undefined) throw new Error('Missing recovering coordinator')
    const report: EvictionReport = {
      key: member.control.key,
      lifecycleGeneration: 0,
      transition: 'recovery:pending',
      path: 'replacement',
      fromEpoch: 1,
      toEpoch: 2,
      evicted: [1],
      removal: false,
    }
    coordinator.yielded(coordinator.selectCandidate('control', report))
    await vi.waitFor(async () => expect(await member.crypto.pending?.list()).toHaveLength(1))
    expect(fetched.mock.calls.some(([request]) => request.topicID === topicID)).toBe(true)
    expect(coordinator.context().admit(report)).not.toBeNull()
    expect(settled).toBe(false)
  } finally {
    release.resolve()
    await member.peer.dispose()
    await recovering.catch(() => {})
  }
})

test('a quarantined unreadable source fetches retained frames without staging them', async () => {
  const createLane = laneModule.createAppLane
  vi.spyOn(laneModule, 'createAppLane').mockImplementation((params) =>
    createLane({ ...params, scheduleDrain: async () => {} }),
  )
  const create = coordinatorModule.createDrainCoordinator
  let coordinator: ReturnType<typeof createDrainCoordinator> | undefined
  vi.spyOn(coordinatorModule, 'createDrainCoordinator').mockImplementation((params) => {
    coordinator = create(params)
    return coordinator
  })
  const hub = new DurableFakeHub()
  const secret = new Uint8Array(32).fill(86)
  const member = makeMLSPeer(hub, 'bob', secret, { handlers: { 'chat/posted': async () => {} } })
  peers.push(member)
  await member.peer.replay()
  hub.detach('bob')
  vi.spyOn(member.mls, 'sendAdmission').mockReturnValue({
    epoch: 1,
    admissible: false,
    reason: 'backup-restored',
  })
  const unwrap = vi.spyOn(member.crypto, 'unwrap')
  const fetch = vi.spyOn(hub, 'fetchTopic')
  const topicID = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  await hub.publish({
    topicID,
    senderDID: 'alice',
    retain: 'log',
    payload: await createFakeCrypto({ epoch: 1, localDID: 'alice' }).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'quarantined' } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    }),
  })
  if (coordinator === undefined) throw new Error('Missing source coordinator')
  const report: EvictionReport = {
    key: member.control.key,
    lifecycleGeneration: 0,
    transition: 'quarantined:source',
    path: 'replacement',
    fromEpoch: 1,
    toEpoch: 2,
    evicted: [1],
    removal: false,
  }
  coordinator.yielded(coordinator.selectCandidate('control', report))
  await vi.waitFor(() =>
    expect(fetch.mock.calls.some(([request]) => request.topicID === topicID)).toBe(true),
  )
  expect(unwrap).not.toHaveBeenCalled()
  expect(coordinator.context().admit(report)).toBeNull()
  expect(coordinator.detail()?.topics[0]?.reason).toBe('source-unreadable')
})

for (const changed of ['transition', 'lifecycleGeneration'] as const)
  test(`select releases predecessor obligation charges for a different ${changed}, retaining their bytes`, async () => {
    const f = await coordinatorFixture()
    const frame = await f.append()
    const obligation: Obligation = {
      ...f.report,
      protocol: 'chat',
      segmentAnchorEpoch: 1,
      topicID: f.topicID,
      occurrences: new Map(),
    }
    const old = {
      ...obligation,
      ...(changed === 'transition'
        ? { transition: 'predecessor:own' }
        : { lifecycleGeneration: 0 }),
    }
    const stale = f.holder.budget.obligationState(obligationKey(old))
    stale.retain({
      topicID: f.topicID,
      logPosition: frame.sequenceID,
      bytes: frame.payload,
      epoch: 1,
    })
    const matching = f.holder.budget.obligationState(obligationKey(obligation))
    const otherGroup = f.holder.budget.obligationState(
      obligationKey({
        ...old,
        key: { ...old.key, groupID: 'another:group' },
      }),
    )
    const otherIncarnation = f.holder.budget.obligationState(
      obligationKey({
        ...old,
        key: { ...old.key, incarnation: 2 },
      }),
    )
    f.hub.trim(f.topicID, '999999999999')
    expect(f.admit()).toBeNull()
    expect(stale.active()).toBe(false)
    expect(stale.retained()).toEqual([])
    expect(matching.active()).toBe(true)
    expect(otherGroup.active()).toBe(true)
    expect(otherIncarnation.active()).toBe(true)
    await f.settle()
    expect(f.records.size).toBe(1)
    expect(f.holder.entries()).toEqual([])
    await vi.waitFor(() => expect(f.holder.budget.bytes()).toBe(0))
  })

test('admission caches frame IDs across repeated inventory snapshots', async () => {
  const f = await coordinatorFixture()
  const frame = await f.append()
  f.holder.add({ topicID: f.topicID, logPosition: frame.sequenceID, bytes: frame.payload })
  const hash = vi.spyOn(laneModule, 'frameID')
  f.admit()
  const first = hash.mock.calls.length
  f.admit()
  f.admit()
  expect(hash.mock.calls.length).toBe(first)
})

for (const state of ['pending', 'latched'] as const)
  test(`retained sends publish while the retention drain is ${state}`, async () => {
    let coordinator: ReturnType<typeof createDrainCoordinator> | undefined
    let mux: ReturnType<typeof createHubMux> | undefined
    const create = coordinatorModule.createDrainCoordinator
    vi.spyOn(coordinatorModule, 'createDrainCoordinator').mockImplementation((params) => {
      mux = params.mux
      coordinator = create(params)
      return coordinator
    })
    const hub = new DurableFakeHub()
    const member = makeMLSPeer(hub, 'bob', new Uint8Array(32).fill(82), {
      handlers: { 'chat/posted': async () => {} },
    })
    peers.push(member)
    await member.peer.replay()
    if (coordinator === undefined || mux === undefined) throw new Error('Missing peer drain')
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const report: EvictionReport = {
      key: member.control.key,
      lifecycleGeneration: 0,
      transition: 'send:draining',
      path: 'received',
      fromEpoch: 1,
      toEpoch: 2,
      evicted: [1],
      removal: false,
    }
    coordinator.context().admit(report)
    if (state === 'latched') {
      mux.observeIngress(() => {
        throw new Error('observer failed')
      })
      await hub.publish({ topicID, senderDID: 'bob', retain: 'log', payload: new Uint8Array([0]) })
      await mux.fetchTopic({ topicID, signal: new AbortController().signal })
      expect(mux.observing()).toBe(false)
    } else {
      const fetch = hub.fetchTopic.bind(hub)
      vi.spyOn(hub, 'fetchTopic').mockImplementation((params) => {
        if (params.topicID === topicID) return Promise.reject(new Error('app log unavailable'))
        return fetch(params)
      })
    }
    coordinator.yielded(coordinator.selectCandidate('control', report))
    await vi.waitFor(() => expect(coordinator?.detail()?.nextRetryAt).toBeTypeOf('number'))
    const before = hub.published.length
    await member.peer.protocol('chat').dispatch('chat/posted', { data: { text: state } })
    await vi.waitFor(() =>
      expect(
        hub.published
          .slice(before)
          .some((message) => message.topicID === topicID && message.senderDID === 'bob'),
      ).toBe(true),
    )
    expect(coordinator.detail()).not.toBeNull()
    expect(coordinator.context().admit(report)).toBeNull()
  })

test.each(['budget', 'fetch-failed'] as const)(
  'staging without frontier advancement uses the %s retry policy',
  async (reason) => {
    const f = await coordinatorFixture()
    const frame = await f.append(1, f.topicID, 'bob')
    const attempt = vi
      .spyOn(traversalModule, 'runDrainAttempt')
      .mockImplementationOnce(async (params) => {
        await params.stage({
          topicID: f.topicID,
          position: frame.sequenceID,
          bytes: frame.payload,
          epoch: 1,
        })
        return reason === 'budget'
          ? { kind: 'continue', reason, frontier: params.frontier, prefixUnknown: false }
          : { kind: 'failed', reason, prefixUnknown: false }
      })
      .mockResolvedValue({ kind: 'settled', frontier: frame.sequenceID, prefixUnknown: false })
    vi.useFakeTimers()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(99)
    expect(f.records.size).toBe(1)
    if (reason === 'budget') {
      expect(attempt).toHaveBeenCalledTimes(2)
      expect(f.admit()).not.toBeNull()
    } else {
      expect(attempt).toHaveBeenCalledTimes(1)
      expect(f.admit()).toBeNull()
      expect(f.coordinator.detail()?.nextRetryAt).toBe(Date.now() + 1)
    }
  },
)

test('an in-flight run completing coverage clears its fence-retry hold', async () => {
  const f = await coordinatorFixture()
  const token = await f.settle()
  const entered = defer<void>()
  const release = defer<void>()
  const stage = f.drainView.stage
  const staging = vi.spyOn(f.drainView, 'stage').mockImplementation(async (...args) => {
    entered.resolve()
    await release.promise
    return stage(...args)
  })
  try {
    await f.append()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await entered.promise
    expect(f.context.validate(token, f.fenceContext)).toBe(false)
    release.resolve()
    await vi.waitFor(() => expect(f.coordinator.detail()).toBeNull())
    staging.mockClear()
    await f.append()
    vi.useFakeTimers()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(0)
    expect(staging, 'fresh work starts without an idle fence-retry cycle').toHaveBeenCalled()
    expect(f.records.size).toBe(2)
    expect(f.coordinator.detail()).toBeNull()
  } finally {
    release.resolve()
  }
})

test('adoption refresh abandons the selected removal before clearing its status', async () => {
  let adopted = false
  const deselected = vi.fn()
  const f = await coordinatorFixture({ isAdopted: async () => adopted })
  f.coordinator.onRetired(deselected)
  const report = { ...f.report, removal: true }
  f.context.admit(report)
  adopted = true
  await f.coordinator.refreshExemptions()
  expect(deselected).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      selection: expect.objectContaining({ transition: report.transition }),
    }),
    'adopted',
  )
  expect(f.coordinator.detail()).toBeNull()
})

test('blind I2: capacity-paused drain stages retained bytes after storage recovers', async () => {
  const f = await coordinatorFixture()
  const old = await f.settle()
  const stage = f.drainView.stage.bind(f.drainView)
  let blocked = true
  const staged = vi.spyOn(f.drainView, 'stage').mockImplementation(async (...args) => {
    if (blocked) throw new Error('storage blocked')
    return stage(...args)
  })
  // Real valid ciphertext, large enough to fill the shared 16 MiB budget.
  for (let n = 0; n < 22; n++) {
    const message = await f.append(1, f.topicID, 'alice', 'x'.repeat(786432))
    f.holder.add({ topicID: f.topicID, logPosition: message.sequenceID, bytes: message.payload })
    if (n === 0) {
      f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
      await vi.waitFor(() => expect(staged).toHaveBeenCalled())
    }
  }
  expect(f.holder.budget.available()).toBe(false)
  expect(f.mux.observing()).toBe(false)
  expect(f.context.validate(old, f.fenceContext)).toBe(false)
  expect(f.admit()).toBeNull()
  expect(f.coordinator.detail()?.topics[0]?.reason).toBe('fetch-capacity')
  blocked = false
  // No host retry/resume; the coordinator's own backoff must drain the debt.
  await vi.waitFor(() => expect(f.records.size).toBe(22), { timeout: 10000 })
  await vi.waitFor(() => expect(f.admit()).not.toBeNull(), { timeout: 10000 })
  expect(staged).toHaveBeenCalled()
  expect(f.holder.budget.available()).toBe(true)
  expect(f.holder.entries()).toHaveLength(0)
  expect(f.holder.budget.bytes(), 'retained bytes and request debt are both released').toBe(0)
  const fresh = f.admit()
  expect(fresh).not.toBeNull()
  if (fresh !== null) expect(f.context.validate(fresh, f.fenceContext)).toBe(true)
  expect(f.context.validate(old, f.fenceContext)).toBe(false)
})

test.each(['budget', 'null-epoch', 'future-epoch'] as const)(
  'r1 frontier: repeated %s interruptions keep multi-page traversal bounded',
  async (mode) => {
    const f = await coordinatorFixture()
    for (let n = 0; n < 630; n++) await f.append(1, f.topicID, 'alice', `frame ${n}`)
    const future = mode === 'future-epoch' ? await f.append(2, f.topicID) : undefined
    const fetch = vi.spyOn(f.hub, 'fetchTopic')
    const attempt = traversalModule.runDrainAttempt
    const pageCounts: Array<{ calls: number; budget: number }> = []
    let changes = 0
    vi.spyOn(traversalModule, 'runDrainAttempt').mockImplementation(async (params) => {
      const before = fetch.mock.calls.length
      const result = await attempt(params)
      pageCounts.push({ calls: fetch.mock.calls.length - before, budget: params.budget.pages })
      // Exercise the next turn's health refresh, after saving this turn's prefix proof.
      if (result.kind === 'continue' && changes < 6) {
        const change = ++changes
        setTimeout(() => {
          if (mode === 'budget') {
            f.holder.budget.charge(17 * 1024 * 1024)
            expect(f.mux.observing()).toBe(false)
            f.holder.budget.release(17 * 1024 * 1024)
            expect(f.mux.observing()).toBe(true)
          } else {
            f.holder.add({
              topicID: f.topicID,
              logPosition: `junk-${change}`,
              bytes: future?.payload ?? new Uint8Array([1, change]),
            })
          }
        }, 0)
      }
      return result
    })
    vi.useFakeTimers()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    await vi.advanceTimersByTimeAsync(1000)
    for (const { calls, budget } of pageCounts)
      expect(calls, 'each production turn respects its fetch-page budget').toBeLessThanOrEqual(
        budget,
      )
    expect(f.records.size).toBe(630)
    expect(f.admit()).not.toBeNull()
    expect(changes).toBe(6)
    expect(
      fetch.mock.calls.length,
      'proved prefixes must not be fetched again',
    ).toBeLessThanOrEqual(32)
  },
)

test('r1 minor 1: a later topic health change refreshes earlier head coverage only', async () => {
  const f = await coordinatorFixture()
  await f.append()
  await f.append(1, 'second-topic')
  const segments = f.drainView.segments()
  vi.spyOn(f.drainView, 'segments').mockReturnValue([
    ...segments,
    { anchorEpoch: 1, departedAt: null, topics: new Map([['chat', 'second-topic']]) },
  ])
  const fetch = f.hub.fetchTopic.bind(f.hub)
  let changed = false
  const calls = vi.spyOn(f.hub, 'fetchTopic').mockImplementation(async (params) => {
    const page = await fetch(params)
    if (params.topicID === 'second-topic' && !changed) {
      changed = true
      f.holder.budget.charge(17 * 1024 * 1024)
      f.holder.budget.release(17 * 1024 * 1024)
    }
    return page
  })
  vi.useFakeTimers()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  await vi.advanceTimersByTimeAsync(0)
  await vi.advanceTimersByTimeAsync(100)
  expect(f.admit()).not.toBeNull()
  expect(calls.mock.calls.filter(([params]) => params.topicID === f.topicID)).toHaveLength(2)
  expect(calls.mock.calls.filter(([params]) => params.topicID === 'second-topic')).toHaveLength(1)
})

test('mid-source health change invalidates control proof but preserves both frontiers and the new source proof', async () => {
  const operations = vi.spyOn(operationModule, 'createDrainOperation')
  const f = await coordinatorFixture()
  await f.append()
  await f.settle()
  const a = f.coordinator.operation(f.report)
  const operationA = operations.mock.results.find(({ value }) => value.handle === a)
    ?.value as operationModule.DrainOperation
  const itemA = [...operationA.progress.values()][0]
  if (itemA === undefined) throw new Error('Missing control proof')
  const frontier = itemA.frontier
  expect(itemA.proof.complete).toBe(true)
  const reportB = { ...f.report, transition: 'health-source-B' }
  const b = f.coordinator.selectCandidate('source', reportB)
  const fetch = f.hub.fetchTopic.bind(f.hub)
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation(async (params) => {
    const result = await fetch(params)
    f.holder.budget.charge(17 * 1024 * 1024)
    f.holder.budget.release(17 * 1024 * 1024)
    return result
  })
  f.coordinator.yielded(b)
  await vi.waitFor(() =>
    expect(operations.mock.results.find(({ value }) => value.handle === b)?.value.phase()).toBe(
      'covered',
    ),
  )
  const operationB = operations.mock.results.find(({ value }) => value.handle === b)
    ?.value as operationModule.DrainOperation
  expect(itemA.frontier, 'health does not erase the control frontier').toBe(frontier)
  expect(itemA.proof.complete, 'earlier control proof is invalidated').toBe(false)
  expect(itemA.proof.targetHead).toBeNull()
  expect([...operationB.progress.values()][0]).toMatchObject({
    frontier,
    proof: { complete: true, targetHead: frontier },
  })
})

test('a health refresh by control A fences the proof generation awaited by source B', async () => {
  const operations = vi.spyOn(operationModule, 'createDrainOperation')
  const f = await coordinatorFixture()
  await f.append()
  await f.settle()
  const reportB = { ...f.report, transition: 'awaited-proof-B' }
  const b = f.coordinator.selectCandidate('source', reportB)
  const operationB = operations.mock.results.find(({ value }) => value.handle === b)
    ?.value as operationModule.DrainOperation
  const entered = defer<void>()
  const release = defer<void>()
  const fresh = defer<void>()
  let secondEntered = false
  const fetch = f.hub.fetchTopic.bind(f.hub)
  vi.spyOn(f.hub, 'fetchTopic')
    .mockImplementationOnce(async (params) => {
      const page = await fetch(params)
      entered.resolve()
      await release.promise
      return page
    })
    .mockImplementationOnce(async (params) => {
      secondEntered = true
      await fresh.promise
      return fetch(params)
    })
    .mockImplementation(fetch)
  try {
    f.coordinator.yielded(b)
    await entered.promise
    const generation = operationB.proofGeneration()
    f.holder.budget.charge(17 * 1024 * 1024)
    f.holder.budget.release(17 * 1024 * 1024)
    expect(f.context.admit(f.report)).toBeNull()
    expect(operationB.proofGeneration()).toBeGreaterThan(generation)
    release.resolve()
    await vi.waitFor(() => expect(operationB.phase() === 'covered' || secondEntered).toBe(true))
    expect(
      [...operationB.progress.values()][0]?.proof.complete,
      'the old awaited page cannot complete a newer proof generation',
    ).toBe(false)
    expect([...operationB.progress.values()][0]?.proof.targetHead).toBeNull()
    fresh.resolve()
    await vi.waitFor(() => expect(f.coordinator.contextFor(b).admit(reportB)).not.toBeNull())
  } finally {
    release.resolve()
    fresh.resolve()
  }
})
