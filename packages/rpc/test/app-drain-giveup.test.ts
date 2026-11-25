import { encodeEventFrame } from '@kumiai/broadcast'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { type LogRecord, renderLogMessage, reset, setup } from '@sozai/log'
import { afterEach, expect, test, vi } from 'vitest'

import type { EvictionReport } from '../src/admission.js'
import { encodeAppAAD } from '../src/app-aad.js'
import { giveUpAppDrain } from '../src/app-drain-giveup.js'
import * as controlSlot from '../src/control/slot.js'
import { bindControlBatch } from '../src/control-batch.js'
import type { AppDrainNotice, PendingAppFrame } from '../src/crypto.js'
import * as drainModule from '../src/drain-coordinator.js'
import * as operationModule from '../src/drain-operation.js'
import * as traversalModule from '../src/drain-traversal.js'
import { createHostBoundary, peerHostFields, wrapPeerHost } from '../src/host-boundary.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS, memoryAuthenticator } from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  makeMLSPeer,
  seedBuiltOperation,
  type TestPeer,
} from './fixtures/peer.js'

const peers: Array<TestPeer> = []
const releases: Array<() => void> = []
afterEach(async () => {
  for (const release of releases.splice(0)) release()
  for (const { peer } of peers.splice(0)) {
    await peer.dispose()
    await peer.drained()
  }
  reset()
  vi.restoreAllMocks()
  vi.useRealTimers()
})

// Keep RED assertions about the public surface, even before the methods exist.
async function skip(peer: object, params?: { topics?: Array<string>; unknownExtent?: true }) {
  const method = Reflect.get(peer, 'skipAppDrain')
  expect(method).toBeTypeOf('function')
  await Reflect.apply(method, peer, [params])
}
async function notices(peer: object): Promise<Array<AppDrainNotice>> {
  const method = Reflect.get(peer, 'listAppDrainNotices')
  expect(method).toBeTypeOf('function')
  return Reflect.apply(method, peer, [])
}
async function fixture(
  options: {
    onAppDrainAbandoned?: (notice: AppDrainNotice) => void
    missingAdmission?: Error
    select?: boolean
    omitClock?: boolean
    now?: () => number
    isAdopted?: (report: EvictionReport) => Promise<boolean>
  } = {},
) {
  const capturedOperations: Array<operationModule.DrainOperation> = []
  const createOperation = operationModule.createDrainOperation
  vi.spyOn(operationModule, 'createDrainOperation').mockImplementation((params) => {
    const operation = createOperation(params)
    capturedOperations.push(operation)
    return operation
  })
  let coordinator: ReturnType<typeof drainModule.createDrainCoordinator> | undefined
  let mux: Parameters<typeof drainModule.createDrainCoordinator>[0]['mux'] | undefined
  let view:
    | ReturnType<Parameters<typeof drainModule.createDrainCoordinator>[0]['lane']['retentionDrain']>
    | undefined
  let lane: Parameters<typeof drainModule.createDrainCoordinator>[0]['lane'] | undefined
  const create = drainModule.createDrainCoordinator
  vi.spyOn(drainModule, 'createDrainCoordinator').mockImplementation((params) => {
    mux = params.mux
    lane = params.lane
    view = params.lane.retentionDrain()
    vi.spyOn(params.lane, 'retentionDrain').mockReturnValue(view)
    coordinator = create({
      ...params,
      ...(options.now === undefined ? {} : { now: options.now }),
      ...(options.isAdopted === undefined ? {} : { isAdopted: options.isAdopted }),
    })
    return coordinator
  })
  const key = { groupID: 'memory-group', incarnation: 1 }
  const records = new Map<string, PendingAppFrame>()
  const store = createPendingDrainDouble({
    key,
    records,
    appliedTransitions: async () => (await member.control.load()).applied.map((row) => row.digest),
  })
  let failOpen = false
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    retainedEpochs: 0,
    pending: {
      ...store,
      persistOpened: async (_state, record) => {
        if (failOpen) throw new Error('app storage unavailable')
        records.set(record.frame.id, record)
      },
      list: async () => [...records.values()],
      complete: async (id) => {
        records.delete(id)
      },
    },
  })
  const clock = crypto.durableClock
  if (clock === undefined) throw new Error('Missing persistence clock')
  if (options.omitClock) Reflect.deleteProperty(crypto, 'durableClock')
  const hub = new DurableFakeHub()
  const missingEntered = defer<void>()
  const missingRelease = defer<void>()
  releases.push(missingRelease.resolve)
  const missingMLS =
    options.missingAdmission === undefined
      ? undefined
      : createMemoryGroupMLS({
          epoch: 1,
          localDID: 'bob',
          members: ['bob', 'alice'],
          durableClock: clock,
          recoverySecret: new Uint8Array(32).fill(117),
        })
  if (missingMLS !== undefined)
    bindControlBatch(missingMLS, {
      key,
      run: async () => {
        missingEntered.resolve()
        await missingRelease.promise
        throw options.missingAdmission
      },
    })
  const member = makeMLSPeer(hub, 'bob', new Uint8Array(32).fill(117), {
    crypto,
    ...(missingMLS === undefined ? {} : { mls: missingMLS }),
    ...(options.omitClock
      ? {
          mls: createMemoryGroupMLS({
            epoch: 1,
            localDID: 'bob',
            members: ['bob', 'alice'],
            durableClock: clock,
          }),
        }
      : {}),
    members: ['bob', 'alice'],
    handlers: { 'chat/posted': async () => {} },
    ...options,
  })
  peers.push(member)
  await member.peer.replay()
  if (coordinator === undefined || mux === undefined || lane === undefined || view === undefined)
    throw new Error('Missing drain')
  const topicID = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  const report: EvictionReport = {
    key,
    transition: 'replacement:next',
    lifecycleGeneration: 0,
    path: 'replacement',
    fromEpoch: 1,
    toEpoch: 10,
    removal: false,
    evicted: [1],
  }
  const fetch = hub.fetchTopic.bind(hub)
  vi.spyOn(hub, 'fetchTopic').mockImplementation((params) =>
    params.topicID === topicID ? Promise.reject(new Error('offline')) : fetch(params),
  )
  const context = coordinator.context()
  if (options.select !== false) {
    expect(context.admit(report)).toBeNull()
    coordinator.yielded(coordinator.selectCandidate('control', report))
    await vi.waitFor(() => expect(coordinator?.detail()?.nextRetryAt).toBeTypeOf('number'))
  }
  return {
    member,
    capturedOperations,
    missingEntered,
    missingRelease,
    clock,
    coordinator,
    mux,
    context,
    key,
    store,
    topicID,
    report,
    crypto,
    hub,
    lane,
    view,
    fetch,
    setOpenFailure: () => {
      failOpen = true
    },
  }
}

test('unknown topic throws TypeError', async () => {
  const f = await fixture()
  await expect(
    skip(f.member.peer, { topics: ['stale'], unknownExtent: true }),
  ).rejects.toBeInstanceOf(TypeError)
  expect(await f.store.exemptions(f.key)).toEqual([])
})
test('null targetHead requires unknownExtent', async () => {
  const f = await fixture()
  await expect(skip(f.member.peer)).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
  expect(await f.store.exemptions(f.key)).toEqual([])
})
test('skip writes exemption and notice; ack clears only the notice; repeat skip is a no-op', async () => {
  const f = await fixture()
  await skip(f.member.peer, { unknownExtent: true })
  const rows = await f.store.exemptions(f.key)
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({
    cause: 'skip',
    transition: f.report.transition,
    scope: { kind: 'source', key: f.key },
  })
  expect(await notices(f.member.peer)).toEqual([{ id: rows[0]?.id, exemption: rows[0] }])
  await skip(f.member.peer, { unknownExtent: true })
  expect(await f.store.exemptions(f.key)).toEqual(rows)
  const ack = Reflect.get(f.member.peer, 'ackAppDrainNotice')
  expect(ack).toBeTypeOf('function')
  await Reflect.apply(ack, f.member.peer, [rows[0]?.id])
  expect(await notices(f.member.peer)).toEqual([])
  expect(await f.store.exemptions(f.key)).toEqual(rows)
  await vi.waitFor(async () => {
    await f.coordinator.refreshExemptions()
    expect(f.context.admit(f.report)?.basis).toBe('exemption')
  })
})
test('exemption write fails without settling; healthy retry commits both rows', async () => {
  const f = await fixture()
  f.store.failAfterFirstWrite()
  await expect(skip(f.member.peer, { unknownExtent: true })).rejects.toThrow(
    'Fault after first row write',
  )
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await f.store.listAppDrainNotices()).toEqual([])
  expect(f.context.admit(f.report)).toBeNull()
  expect(f.member.peer.appDrain()).not.toBeNull()
  await skip(f.member.peer, { unknownExtent: true })
  expect(await f.store.exemptions(f.key)).toHaveLength(1)
  expect(await f.store.listAppDrainNotices()).toHaveLength(1)
  expect(f.context.admit(f.report)?.basis).toBe('exemption')
})
for (const mode of ['observer-throw', 'lane-end', 'lane-end-abandon'] as const) {
  test(`explicit give-up while not observing: ${mode}`, async () => {
    const f = await pendingAdoption()
    vi.spyOn(f.hub, 'fetchTopic').mockResolvedValue({
      head: '005',
      oldest: '001',
      messages: [],
      gap: false,
    })
    f.coordinator.retryNow()
    await vi.waitFor(() => expect(f.member.peer.appDrain()?.topics[0]?.targetHead).toBe('005'))
    if (mode === 'observer-throw') {
      vi.spyOn(f.crypto, 'frameEpoch').mockImplementation(() => {
        throw new Error('decoder latch')
      })
      f.mux
        .retainedIngress()
        .add({ topicID: f.topicID, logPosition: '001', bytes: new Uint8Array([1]) })
      f.context.admit(f.report)
    } else await f.mux.dispose()
    vi.useFakeTimers()
    for (const delay of [100, 200, 400]) {
      const before = f.coordinator.detail()?.attempts ?? 0
      f.coordinator.retryNow()
      await vi.advanceTimersByTimeAsync(delay)
      expect(f.context.admit(f.report)).toBeNull()
      expect(f.coordinator.detail()?.attempts).toBeGreaterThan(before)
      expect(f.coordinator.detail()?.topics[0]?.reason).toBe('observation-lost')
    }
    await expect(skip(f.member.peer)).rejects.toMatchObject({ name: 'AppDrainUnknownExtentError' })
    if (mode === 'lane-end-abandon') await f.member.peer.abandon()
    else await skip(f.member.peer, { unknownExtent: true })
    expect(await f.store.exemptions(f.key)).toMatchObject([
      { cause: mode === 'lane-end-abandon' ? 'abandon' : 'skip' },
    ])
    expect(await f.store.listAppDrainNotices()).toHaveLength(1)
    expect(f.context.admit(f.report)?.basis).toBe('exemption')
    vi.useRealTimers()
    f.release.resolve()
    await f.adopting
    expect(f.member.mls.epoch()).toBe(10)
    expect(await f.store.exemptions(f.key)).toEqual([])
    expect(await f.store.listAppDrainNotices()).toHaveLength(1)
  })
}
test('exemption-based token fails validate once its exemption row is gone', async () => {
  const f = await fixture()
  await skip(f.member.peer, { unknownExtent: true })
  const token = f.context.admit(f.report)
  expect(token?.basis).toBe('exemption')
  if (token === null) throw new Error('Missing token')
  f.store.adoptTransition(f.report.transition)
  await Reflect.get(f.coordinator, 'refreshExemptions')?.()
  expect(f.context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(false)
})
test('retained-ingress addition after exemption-based admission fails validate', async () => {
  const f = await fixture()
  await skip(f.member.peer, { unknownExtent: true })
  const token = f.context.admit(f.report)
  expect(token?.basis).toBe('exemption')
  if (token === null) throw new Error('Missing token')
  f.mux
    .retainedIngress()
    .add({ topicID: 'another-topic', logPosition: '001', bytes: new Uint8Array([3]) })
  expect(f.context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(false)
})
test('exemption for another source key is ignored', async () => {
  const f = await fixture()
  const read = vi.spyOn(f.crypto.pending, 'exemptions').mockResolvedValue([
    {
      id: 'wrong-source',
      key: { ...f.key, incarnation: 2 },
      transition: f.report.transition,
      cause: 'skip',
      at: 1,
      scope: { kind: 'source', key: { ...f.key, incarnation: 2 } },
    },
  ])
  await Reflect.get(f.coordinator, 'refreshExemptions')?.()
  expect(f.context.admit(f.report)).toBeNull()
  expect(read).toHaveBeenCalled()
})
test('held exemption write cannot authorise submission before commit', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const abandon = f.crypto.pending.abandon
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (params) => {
    entered.resolve()
    await release.promise
    await abandon(params)
  })
  expect(Reflect.get(f.member.peer, 'skipAppDrain')).toBeTypeOf('function')
  const skipping = skip(f.member.peer, { unknownExtent: true })
  await entered.promise
  expect(f.context.admit(f.report)).toBeNull()
  expect(await f.store.exemptions(f.key)).toEqual([])
  release.resolve()
  await skipping
  expect(f.context.admit(f.report)?.basis).toBe('exemption')
})
test('onAppDrainAbandoned is classified as a callback', () => {
  expect(Reflect.get(peerHostFields, 'onAppDrainAbandoned')).toBe('callback')
  const callback = vi.fn()
  const boundary = createHostBoundary()
  const wrapped = wrapPeerHost(boundary, { onAppDrainAbandoned: callback })
  wrapped.onAppDrainAbandoned()
  expect(callback).toHaveBeenCalledTimes(1)
})

test('partial skip leaves the rest pending', async () => {
  const f = await fixture()
  const second = 'another-retained-topic'
  vi.spyOn(f.lane, 'heldFrames').mockReturnValue([
    {
      protocol: 'chat',
      topicID: second,
      position: '001',
      bytes: new Uint8Array([1]),
      segment: null,
    },
  ])
  expect(f.context.admit(f.report)).toBeNull()
  await skip(f.member.peer, { topics: [f.topicID], unknownExtent: true })
  expect(await f.store.exemptions(f.key)).toHaveLength(1)
  expect(f.member.peer.appDrain()?.topics.map((topic) => topic.topicID)).toEqual([second])
  expect(f.context.admit(f.report)).toBeNull()
})

test('later frame after a finite skip opens a new obligation', async () => {
  const f = await fixture()
  vi.spyOn(f.hub, 'fetchTopic').mockResolvedValue({
    head: '005',
    oldest: '001',
    messages: [],
    gap: false,
  })
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.member.peer.appDrain()?.topics[0]?.targetHead).toBe('005'))
  await skip(f.member.peer)
  expect((await f.store.exemptions(f.key))[0]?.scope).toMatchObject({
    kind: 'topics',
    topics: [{ targetHead: '005' }],
  })
  expect(f.member.peer.appDrain()).toBeNull()
  f.mux
    .retainedIngress()
    .add({ topicID: f.topicID, logPosition: '006', bytes: new Uint8Array([1]) })
  expect(f.context.admit(f.report)).toBeNull()
  f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
  expect(f.member.peer.appDrain()?.topics).toHaveLength(1)
  vi.spyOn(f.hub, 'fetchTopic').mockResolvedValue({
    head: '006',
    oldest: '001',
    messages: [],
    gap: false,
  })
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.member.peer.appDrain()?.topics[0]?.targetHead).toBe('006'))
  await skip(f.member.peer)
  expect((await f.store.exemptions(f.key)).at(-1)?.scope).toMatchObject({
    kind: 'topics',
    topics: [{ after: '005', targetHead: '006' }],
  })
})

test('abandon on a recovery-only peer does not await ready', async () => {
  const gate = defer<void>()
  const hub = new DurableFakeHub()
  const member = makeMLSPeer(hub, 'recovery', new Uint8Array(32).fill(119), { recoveryOnly: true })
  peers.push(member)
  vi.spyOn(member.mls, 'exportRecoverySecret').mockImplementation(async () => {
    await gate.promise
    return new Uint8Array(32)
  })
  let abandoned = false
  const work = member.peer.abandon().then(() => {
    abandoned = true
  })
  void work.catch(() => {})
  try {
    await vi.waitFor(() => expect(abandoned).toBe(true))
    await work
  } finally {
    gate.resolve()
  }
})

for (const path of ['received', 'replacement'] as const) {
  test(`already adopted ${path} transition settles before first give-up beyond the commit window`, async () => {
    const f = await fixture({ select: false })
    f.coordinator.yielded(
      f.coordinator.selectCandidate('control', { ...f.report, path, toEpoch: 2 }),
    )
    f.crypto.setEpoch(100)
    vi.spyOn(f.member.mls, 'readEpoch').mockResolvedValue(100)
    await expect(skip(f.member.peer, { unknownExtent: true })).resolves.toBeUndefined()
    expect(await f.store.exemptions(f.key)).toEqual([])
    expect(await f.store.listAppDrainNotices()).toEqual([])
    expect(f.member.peer.appDrain()).toBeNull()
  })
}

for (const cause of ['manual-recovery', 'successor'] as const) {
  test(`${cause} writes exemption and notice`, async () => {
    const f = await fixture()
    f.coordinator.selectCandidate('source', f.report)
    await giveUpAppDrain(f.member.peer, cause)
    expect(await f.store.exemptions(f.key)).toMatchObject([
      { cause, scope: { kind: 'source', key: f.key } },
    ])
    expect(await f.store.listAppDrainNotices()).toMatchObject([{ exemption: { cause } }])
  })
}

test('blind M1: notice replay observes async abandonment rejections', async () => {
  const unhandled: Array<unknown> = []
  const onUnhandled = (error: unknown) => unhandled.push(error)
  process.on('unhandledRejection', onUnhandled)
  releases.push(() => process.off('unhandledRejection', onUnhandled))
  const logs: Array<LogRecord> = []
  setup({
    sinks: { capture: (record) => logs.push(record) },
    loggers: [
      { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
      { category: ['kumiai'], lowestLevel: 'debug', sinks: ['capture'] },
    ],
  })
  const listener = vi.fn(async () => {
    throw new Error('host listener failed')
  })
  const f = await pendingAdoption(await fixture({ onAppDrainAbandoned: listener }))
  try {
    await skip(f.member.peer, { unknownExtent: true })
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
    await vi.waitFor(() =>
      expect(logs.some((record) => renderLogMessage(record).includes('listener failed'))).toBe(
        true,
      ),
    )
    expect(unhandled).toEqual([])
    f.release.resolve()
    await f.adopting
    expect(await f.store.exemptions(f.key)).toEqual([])
    await f.crypto.pending.abandon({
      exemption: {
        id: 'second-owed-notice',
        key: f.key,
        transition: 'another-transition',
        scope: { kind: 'source', key: f.key },
        cause: 'skip',
        at: 18,
      },
    })
    const expected = await notices(f.member.peer)
    await f.member.peer.dispose()
    const reportedBeforeReplay = logs.filter((record) =>
      renderLogMessage(record).includes('listener failed'),
    ).length
    const replayed = vi.fn(async () => {
      throw new Error('replayed listener failed')
    })
    const restarted = makeMLSPeer(f.hub, 'bob', new Uint8Array(32).fill(117), {
      restartOf: f.member,
      handlers: { 'chat/posted': async () => {} },
      onAppDrainAbandoned: replayed,
    })
    peers.push(restarted)
    await vi.waitFor(() => expect(replayed).toHaveBeenCalledTimes(expected.length))
    for (const notice of expected) {
      expect(replayed).toHaveBeenCalledWith(notice)
      await restarted.peer.ackAppDrainNotice(notice.id)
    }
    expect(await restarted.peer.listAppDrainNotices()).toEqual([])
    await vi.waitFor(() =>
      expect(
        logs.filter((record) => renderLogMessage(record).includes('listener failed')).length,
      ).toBeGreaterThan(reportedBeforeReplay),
    )
    expect(unhandled).toEqual([])
  } finally {
    f.release.resolve()
    await f.adopting
  }
})

test.each([false, true])(
  'drop-frame writes before memory changes; a failed write leaves the frame available (obligation=%s)',
  async (obligation) => {
    const f = await fixture({ select: false })
    const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    f.setOpenFailure()
    const payload = await sender.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
      aad: encodeAppAAD({ topicID: f.topicID, intent: 'log' }),
    })
    vi.spyOn(f.hub, 'fetchTopic').mockImplementation(f.fetch)
    const { sequenceID: position } = await f.hub.publish({
      topicID: f.topicID,
      senderDID: 'alice',
      payload,
      retain: 'log',
    })
    await f.member.peer.retryAppDelivery()
    await vi.waitFor(() =>
      expect(f.lane.heldFrames().map((frame) => frame.position)).toContain(position),
    )
    if (obligation) {
      f.context.admit(f.report)
      f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
    }
    f.store.failAfterFirstWrite()
    await expect(f.member.peer.dropAppFrame({ topicID: f.topicID, position })).rejects.toThrow(
      'Fault after first row write',
    )
    expect(f.lane.heldFrames().map((frame) => frame.position)).toContain(position)
    expect(await f.store.exemptions(f.key)).toEqual([])
    await f.member.peer.dropAppFrame({ topicID: f.topicID, position })
    expect(f.lane.heldFrames().map((frame) => frame.position)).not.toContain(position)
    expect(await f.store.exemptions(f.key)).toMatchObject(
      obligation ? [{ cause: 'drop-frame', scope: { kind: 'occurrence', position } }] : [],
    )
    expect(await notices(f.member.peer)).toHaveLength(1)
  },
)

async function pendingAdoption(input?: Awaited<ReturnType<typeof fixture>>) {
  const f = input ?? (await fixture())
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const done = defer<void>()
  void done.promise.catch(() => {})
  const candidate = createMemoryGroupMLS({ epoch: 10, localDID: 'bob' }).serializeState()
  let submitted = 0
  f.member.database.bindTransactions(async (_group, work) =>
    work(async (_record, publish, context) => {
      if (context !== undefined) {
        entered.resolve()
        await release.promise
        context.fence()
        f.store.adoptTransition(f.report.transition)
        submitted++
      }
      publish()
    }),
  )
  // The portable host installs its candidate only after the production coordinator's fence.
  const attempt = async () => {
    const token = f.context.admit(f.report)
    if (token === null) return false
    await f.member.database.saveState('bob', candidate, undefined, {
      fence: () => {
        if (!f.context.validate(token, { startVersion: () => f.clock.current() }))
          throw new Error('adoption refused')
      },
    })
    f.member.mls.restoreState(candidate)
    f.crypto.setEpoch(10)
    stopRetry()
    done.resolve()
    return true
  }
  const stopRetry = f.coordinator.onSettled(() => {
    void attempt().catch((error: unknown) => {
      if (!(error instanceof Error) || error.message !== 'adoption refused') {
        done.reject(error)
        return
      }
      f.coordinator.yielded(f.coordinator.selectCandidate('control', f.report))
      f.coordinator.retryNow()
    })
  })
  expect(await attempt()).toBe(false)
  return { ...f, entered, release, adopting: done.promise, attempt, submitted: () => submitted }
}

for (const order of ['exemption-first', 'submission-first', 'failed-write'] as const) {
  test(`skip racing transition adoption: ${order}`, async () => {
    const f = await pendingAdoption()
    const entered = defer<void>()
    const release = defer<void>()
    releases.push(release.resolve)
    const abandon = f.crypto.pending.abandon
    vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (params) => {
      entered.resolve()
      await release.promise
      await abandon(params)
    })
    expect(Reflect.get(f.member.peer, 'skipAppDrain')).toBeTypeOf('function')
    const skipping = skip(f.member.peer, { unknownExtent: true })
    void skipping.catch(() => {})
    await entered.promise
    expect(f.context.admit(f.report)).toBeNull()
    expect(f.submitted()).toBe(0)
    if (order === 'submission-first') f.release.resolve()
    if (order === 'failed-write') f.store.failAfterFirstWrite()
    release.resolve()
    if (order === 'failed-write') {
      await expect(skipping).rejects.toThrow('Fault after first row write')
      expect(await f.store.exemptions(f.key)).toEqual([])
      expect(await f.store.listAppDrainNotices()).toEqual([])
      expect(f.submitted()).toBe(0)
      expect(f.member.peer.appDrain()).not.toBeNull()
      await skip(f.member.peer, { unknownExtent: true })
    } else await skipping
    if (order !== 'submission-first') {
      await f.entered.promise
      expect(await f.store.exemptions(f.key)).toHaveLength(1)
      await skip(f.member.peer, { unknownExtent: true })
      expect(await f.store.listAppDrainNotices()).toHaveLength(1)
      f.release.resolve()
    }
    await f.adopting
    expect(f.member.mls.epoch()).toBe(10)
    expect(f.submitted()).toBe(1)
    expect(await f.store.exemptions(f.key)).toEqual([])
    expect(await f.store.listAppDrainNotices()).toHaveLength(1)
  })
}

for (const field of ['key', 'transition', 'generation'] as const) {
  test(`exemption token revalidates its ${field}`, async () => {
    const f = await fixture()
    await skip(f.member.peer, { unknownExtent: true })
    const token = f.context.admit(f.report)
    expect(token?.basis).toBe('exemption')
    if (token === null) throw new Error('Missing token')
    if (field === 'key') token.key = { ...token.key, incarnation: 2 }
    else if (field === 'transition') token.transition = 'another-transition'
    else token.lifecycleGeneration++
    expect(f.context.validate(token, { startVersion: () => token.durable.writeVersion })).toBe(
      false,
    )
  })
}

test('terminal opened drainage notifies coordinator authority waiters', async () => {
  const f = await fixture()
  const authority = vi.fn()
  f.coordinator.onAuthorityChanged(authority)
  await f.member.peer.drainOpened()
  expect(authority).toHaveBeenCalledWith('closed')
})

test('unknown-extent give-up releases observer-failed bytes at commit', async () => {
  const f = await fixture()
  vi.spyOn(f.crypto, 'frameEpoch').mockImplementation(() => {
    throw new Error('decoder failed')
  })
  const holder = f.mux.retainedIngress()
  holder.add({ topicID: f.topicID, logPosition: '001', bytes: new Uint8Array([1]) })
  expect(holder.entries()).toHaveLength(1)
  await skip(f.member.peer, { unknownExtent: true })
  expect(holder.entries()).toEqual([])
})

test('a pending double never drops past a host-owned persisted record', async () => {
  const key = { groupID: 'memory-group', incarnation: 1 }
  const record: PendingAppFrame = {
    frame: {
      ...key,
      id: 'earlier-frame',
      topicID: 'retained-topic',
      protocol: 'chat',
      segment: 1,
      position: '001',
      procedure: 'posted',
    },
    payload: new Uint8Array([1]),
    senderDID: 'alice',
    epoch: 1,
    idempotencyKey: 'earlier-frame',
  }
  const rows = new Map([[record.frame.id, record]])
  const crypto = createFakeCrypto({
    pending: {
      persistOpened: async () => {},
      list: async () => [...rows.values()],
      complete: async (id) => {
        rows.delete(id)
      },
    },
  })
  const drop = { topicID: 'retained-topic', position: '002', frameID: 'later-frame' }
  await expect(
    crypto.pending.abandon({
      exemption: {
        id: 'drop-decision',
        key,
        transition: 'drop-transition',
        scope: { kind: 'occurrence', ...drop },
        cause: 'drop-frame',
        at: 1,
      },
      drop,
    }),
  ).rejects.toThrow()
  expect(await crypto.pending.exemptions(key)).toEqual([])
  expect(await crypto.pending.listAppDrainNotices()).toEqual([])
})

test('submission validation before an exemption commits requires proven coverage', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const abandon = f.crypto.pending.abandon
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (params) => {
    entered.resolve()
    await release.promise
    await abandon(params)
  })
  expect(Reflect.get(f.member.peer, 'skipAppDrain')).toBeTypeOf('function')
  const skipping = skip(f.member.peer, { unknownExtent: true })
  await entered.promise
  expect(f.context.admit(f.report)).toBeNull()
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation(f.fetch)
  f.coordinator.retryNow()
  await vi.waitFor(() => expect(f.context.admit(f.report)?.basis).toBe('coverage'))
  const token = f.context.admit(f.report)
  if (token === null) throw new Error('Missing coverage token')
  expect(f.context.validate(token, { startVersion: () => f.clock.current() })).toBe(true)
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await f.store.listAppDrainNotices()).toEqual([])
  release.resolve()
  await skipping
  expect(await f.store.exemptions(f.key)).toHaveLength(1)
  expect(await f.store.listAppDrainNotices()).toHaveLength(1)
})

test('skip with no open obligation performs no write', async () => {
  const f = await fixture({ select: false })
  const write = vi.spyOn(f.crypto.pending, 'abandon')
  await skip(f.member.peer)
  expect(write).not.toHaveBeenCalled()
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await f.store.listAppDrainNotices()).toEqual([])
})

test('an adopted replacement digest settles before first give-up without an epoch change', async () => {
  const f = await fixture()
  const snapshot = await f.member.control.load()
  vi.spyOn(f.member.control, 'load').mockResolvedValue({
    ...snapshot,
    applied: [
      {
        epoch: 1,
        digest: f.report.transition,
        payloadDigest: 'replacement-payload',
        sequenceID: '000000000001',
        opID: null,
        removed: false,
      },
    ],
  })
  expect(f.member.mls.epoch()).toBe(f.report.fromEpoch)
  await expect(
    skip(f.member.peer, { topics: [f.topicID], unknownExtent: true }),
  ).resolves.toBeUndefined()
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await f.store.listAppDrainNotices()).toEqual([])
  expect(f.member.peer.appDrain()).toBeNull()
})

for (const state of ['epoch', 'applied'] as const) {
  for (const entry of ['abandon', 'manual-recovery', 'successor', 'skip'] as const) {
    test(`external ${state} adoption settles unadmitted coordinator before ${entry}`, async () => {
      const f = await fixture()
      expect(f.context.admit(f.report)).toBeNull()
      if (entry === 'manual-recovery' || entry === 'successor')
        f.coordinator.selectCandidate('source', f.report)
      if (state === 'epoch') {
        const candidate = createMemoryGroupMLS({ epoch: 100, localDID: 'bob' }).serializeState()
        await f.member.database.saveState('bob', candidate)
        f.member.mls.restoreState(candidate)
        f.crypto.setEpoch(100)
        expect(await f.member.mls.readEpoch()).toBe(100)
      } else {
        await f.member.control.apply(
          {
            putApplied: [
              {
                epoch: 1,
                digest: f.report.transition,
                payloadDigest: 'replacement-payload',
                sequenceID: '000000000001',
                opID: null,
                removed: false,
              },
            ],
          },
          'external-adoption',
        )
        expect(f.member.mls.epoch()).toBe(f.report.fromEpoch)
      }
      const write = vi.spyOn(f.crypto.pending, 'abandon')
      if (entry === 'abandon') await expect(f.member.peer.abandon()).resolves.toBeUndefined()
      else if (entry === 'skip') await expect(skip(f.member.peer)).resolves.toBeUndefined()
      else await expect(giveUpAppDrain(f.member.peer, entry)).resolves.toBeUndefined()
      expect(write).not.toHaveBeenCalled()
      expect(await f.store.exemptions(f.key)).toEqual([])
      expect(await notices(f.member.peer)).toEqual([])
      expect(f.member.peer.appDrain()).toBeNull()
      await expect(skip(f.member.peer, { topics: [f.topicID] })).rejects.toBeInstanceOf(TypeError)
    })
  }
}

test('adoption refresh notifies settled listeners once after clearing the drain', async () => {
  const f = await pendingAdoption()
  await skip(f.member.peer, { unknownExtent: true })
  f.release.resolve()
  await f.adopting
  const settled = vi.fn(() => expect(f.coordinator.detail()).toBeNull())
  f.coordinator.onSettled(settled)
  await f.coordinator.refreshExemptions()
  expect(settled).toHaveBeenCalledTimes(1)
  await f.coordinator.refreshExemptions()
  expect(settled).toHaveBeenCalledTimes(1)
})

for (const entry of ['abandon', 'manual-recovery', 'successor', 'skip'] as const) {
  test(`adopted exemption settles coordinator before ${entry}`, async () => {
    const f = await pendingAdoption()
    await skip(f.member.peer, { unknownExtent: true })
    f.release.resolve()
    await f.adopting
    const before = await notices(f.member.peer)
    const write = vi.spyOn(f.crypto.pending, 'abandon')
    if (entry === 'abandon') {
      await f.member.control.apply(
        {
          putWelcomes: [
            { opID: 'owed-after-adoption', welcome: new Uint8Array([3]), recipients: ['guest'] },
          ],
        },
        'owed-after-adoption',
      )
      await expect(f.member.peer.abandon()).resolves.toBeUndefined()
      expect((await f.member.control.load()).welcomes).toEqual([])
    } else if (entry === 'skip') await expect(skip(f.member.peer)).resolves.toBeUndefined()
    else await expect(giveUpAppDrain(f.member.peer, entry)).resolves.toBeUndefined()
    expect(write).not.toHaveBeenCalled()
    expect(await notices(f.member.peer)).toEqual(before)
    expect(f.member.peer.appDrain()).toBeNull()
    await expect(skip(f.member.peer, { topics: [f.topicID] })).rejects.toBeInstanceOf(TypeError)
  })
}

test('resolved writer clock refuses stale snapshots and admits exemption without crypto clock', async () => {
  const f = await pendingAdoption(await fixture({ omitClock: true }))
  await f.mux.dispose()
  await skip(f.member.peer, { unknownExtent: true })
  const token = f.context.admit(f.report)
  expect(token?.basis).toBe('exemption')
  if (token === null) throw new Error('Missing exemption token')
  expect(token.durable.writeVersion).toBe(f.clock.current())
  expect(f.context.validate(token, { startVersion: () => f.clock.current() })).toBe(true)
  await f.member.control.apply({}, 'external-clock-write')
  expect(f.context.admit(f.report)).toBeNull()
  await f.coordinator.refreshExemptions()
  expect(f.context.admit(f.report)?.basis).toBe('exemption')
  f.release.resolve()
  await f.adopting
  expect(f.member.mls.epoch()).toBe(10)
  expect(await f.store.exemptions(f.key)).toEqual([])
})

test('all-topic unknown skip is one atomic source decision', async () => {
  const f = await fixture()
  vi.spyOn(f.lane, 'heldFrames').mockReturnValue([
    {
      protocol: 'chat',
      topicID: 'second',
      position: '001',
      bytes: new Uint8Array([1]),
      segment: null,
    },
  ])
  f.context.admit(f.report)
  const abandon = vi.spyOn(f.crypto.pending, 'abandon')
  f.store.failAfterFirstWrite()
  await expect(skip(f.member.peer, { unknownExtent: true })).rejects.toThrow(
    'Fault after first row write',
  )
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await notices(f.member.peer)).toEqual([])
  await skip(f.member.peer, { unknownExtent: true })
  expect(await f.store.exemptions(f.key)).toMatchObject([{ scope: { kind: 'source', key: f.key } }])
  expect(await notices(f.member.peer)).toHaveLength(1)
  expect(abandon).toHaveBeenCalledTimes(2)
})

test('partial multi-topic skip retry keeps committed decisions and notifies only new notices', async () => {
  const listener = vi.fn()
  const f = await fixture({ onAppDrainAbandoned: listener, now: () => 12345 })
  vi.spyOn(f.lane, 'heldFrames').mockReturnValue(
    ['second', 'third'].map((topicID) => ({
      protocol: 'chat',
      topicID,
      position: '001',
      bytes: new Uint8Array([1]),
      segment: null,
    })),
  )
  f.context.admit(f.report)
  const abandon = f.crypto.pending.abandon
  let writes = 0
  const inputs: Array<Parameters<typeof abandon>[0]> = []
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
    inputs.push(structuredClone(input))
    if (++writes === 2) throw new Error('second topic write failed')
    await abandon(input)
  })
  const options = { topics: [f.topicID, 'second'], unknownExtent: true as const }
  await expect(skip(f.member.peer, options)).rejects.toThrow('second topic write failed')
  expect(await f.store.exemptions(f.key)).toHaveLength(1)
  await expect(
    skip(f.member.peer, { unknownExtent: true, topics: ['second', f.topicID] }),
  ).resolves.toBeUndefined()
  const rows = await f.store.exemptions(f.key)
  expect(rows).toHaveLength(2)
  expect(inputs[2], 'partial retry preserves the failed decision identity and frontier').toEqual(
    inputs[1],
  )
  expect(rows.every((row) => row.at === 12345)).toBe(true)
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(2))
  expect(listener.mock.calls.map(([notice]) => notice.id)).toEqual(rows.map((row) => row.id))
  expect(f.member.peer.appDrain()?.topics.map((topic) => topic.topicID)).toEqual(['third'])
  await skip(f.member.peer, options)
  expect(await f.store.exemptions(f.key)).toEqual(rows)
})

test('drop waits for readiness before mutating the restored lane', async () => {
  const gate = defer<void>()
  releases.push(gate.resolve)
  const crypto = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    pending: { persistOpened: async () => {}, list: async () => [], complete: async () => {} },
  })
  const member = makeMLSPeer(new DurableFakeHub(), 'bob', new Uint8Array(32).fill(119), { crypto })
  peers.push(member)
  vi.spyOn(member.mls, 'exportRecoverySecret').mockImplementation(async () => {
    await gate.promise
    return new Uint8Array(32)
  })
  let settled = false
  const dropping = member.peer.dropAppFrame({ topicID: 'unknown-topic', position: '001' }).then(
    () => {
      settled = true
    },
    () => {
      settled = true
    },
  )
  void dropping.catch(() => {})
  // Replay is an independent public action and stays parked at the same readiness gate.
  const replay = member.peer.replay()
  void replay.catch(() => {})
  await vi.waitFor(() => expect(member.mls.exportRecoverySecret).toHaveBeenCalled())
  await Promise.resolve()
  expect(settled).toBe(false)
  gate.resolve()
  await replay
  await dropping
  expect(settled).toBe(true)
})

test('coverage adoption discards old obligations even after late evicted frames', async () => {
  const f = await pendingAdoption()
  f.setOpenFailure()
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation(f.fetch)
  f.coordinator.retryNow()
  await f.entered.promise
  f.release.resolve()
  await f.adopting
  f.mux
    .retainedIngress()
    .add({ topicID: f.topicID, logPosition: 'late', bytes: new Uint8Array([1]) })
  await expect(skip(f.member.peer)).resolves.toBeUndefined()
  expect(await f.store.exemptions(f.key)).toEqual([])
  expect(await notices(f.member.peer)).toEqual([])
  expect(f.member.peer.appDrain()).toBeNull()
})

test('repeated no-obligation drops leave no exemption rows or synthetic transition', async () => {
  const f = await fixture({ select: false })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  f.setOpenFailure()
  vi.spyOn(f.hub, 'fetchTopic').mockImplementation(f.fetch)
  for (let n = 1; n <= 4; n++) {
    const payload = await sender.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { n } }),
      aad: encodeAppAAD({ topicID: f.topicID, intent: 'log' }),
    })
    const { sequenceID: position } = await f.hub.publish({
      topicID: f.topicID,
      senderDID: 'alice',
      payload,
      retain: 'log',
    })
    await f.member.peer.retryAppDelivery()
    await vi.waitFor(() =>
      expect(f.lane.heldFrames().map((frame) => frame.position)).toContain(position),
    )
    await f.member.peer.dropAppFrame({ topicID: f.topicID, position })
    expect(await f.store.exemptions(f.key)).toEqual([])
    expect(f.member.peer.appDrain()).toBeNull()
    expect(await notices(f.member.peer)).toHaveLength(n)
    expect(
      (await notices(f.member.peer)).every((notice) => notice.exemption.transition === null),
    ).toBe(true)
  }
})

test.each(['control', 'source', 'source-only'] as const)(
  'partial unknown skip stops at actual %s-slot replacement between writes',
  async (slot) => {
    const f = await fixture({ select: slot !== 'source-only' })
    vi.spyOn(f.lane, 'heldFrames').mockReturnValue(
      ['second', 'third'].map((topicID) => ({
        protocol: 'chat',
        topicID,
        position: '001',
        bytes: new Uint8Array([1]),
        segment: null,
      })),
    )
    if (slot !== 'source-only') f.context.admit(f.report)
    const source = slot !== 'control' ? f.member.peer.drainSource(f.report) : undefined
    if (slot === 'source-only') expect(f.coordinator.candidate('control')).toBeUndefined()
    const entered = defer<void>()
    const release = defer<void>()
    releases.push(() => release.resolve())
    const read = f.crypto.pending.exemptions.bind(f.crypto.pending)
    let writes = 0
    const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
    vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
      const result = await abandon(input)
      writes++
      return result
    })
    vi.spyOn(f.crypto.pending, 'exemptions').mockImplementation(async (key) => {
      if (writes === 1) {
        entered.resolve()
        await release.promise
      }
      return read(key)
    })
    const outcome = f.coordinator
      .giveUp('skip', {
        topics: [f.topicID, 'second'],
        unknownExtent: true,
      })
      .then(
        () => null,
        (error: unknown) => error,
      )
    await entered.promise
    const queued = f.coordinator
      .giveUp('skip', { topics: [f.topicID, 'second'], unknownExtent: true })
      .then(
        () => null,
        (error: unknown) => error,
      )
    const next = { ...f.report, transition: 'T2', evicted: [1, 2] }
    const replacement = slot !== 'control' ? f.member.peer.drainSource(next) : undefined
    if (slot === 'control') {
      f.context.admit(next)
      f.coordinator.yielded(f.coordinator.selectCandidate('control', next))
    }
    const nextHandle = f.coordinator.operation(next)
    f.coordinator.retrySubmission(nextHandle, new Error('T2 retry'))
    release.resolve()
    const error = await outcome
    expect(await queued).toMatchObject({ name: 'AppDrainSupersededError' })
    const rows = await f.store.exemptions(f.key)
    expect(
      rows.some((row) => row.transition === 'T2'),
      'no decision ever names T2',
    ).toBe(false)
    expect(rows).toHaveLength(1)
    const firstRow = rows[0]
    if (firstRow === undefined) throw new Error('Missing committed T1 decision')
    expect(await notices(f.member.peer), 'the first committed T1 notice remains owed').toEqual([
      { id: firstRow.id, exemption: firstRow },
    ])
    expect(error).toMatchObject({ name: 'AppDrainSupersededError' })
    expect(f.coordinator.detail()?.transition).toBe('T2')
    expect(
      f.capturedOperations.find((operation) => operation.handle === nextHandle)?.execution()
        .nextRetryAt,
    ).toEqual(expect.any(Number))
    if (source !== undefined)
      await expect(source).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
    f.coordinator.cancel(nextHandle)
    if (replacement !== undefined)
      await expect(replacement).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
  },
)

test('retry of a failed decision preserves its ID, timestamp and frozen scope', async () => {
  const f = await fixture()
  const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
  const inputs: Array<Parameters<typeof abandon>[0]> = []
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
    inputs.push(structuredClone(input))
    if (inputs.length === 1) throw new Error('ambiguous write')
    await abandon(input)
  })
  await expect(skip(f.member.peer, { unknownExtent: true })).rejects.toThrow('ambiguous write')
  await skip(f.member.peer, { unknownExtent: true })
  expect(inputs[1], 'retry submits the identical durable decision').toEqual(inputs[0])
  expect(await notices(f.member.peer)).toHaveLength(1)
})

test('operation give-up freezes every scope before the first write', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
  let writes = 0
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
    await abandon(input)
    if (++writes === 1) {
      entered.resolve()
      await release.promise
    }
  })
  const handle = f.coordinator.findOperation(f.report)
  if (handle === undefined) throw new Error('Missing operation')
  const scopes = [
    { kind: 'unbounded' as const, topicID: f.topicID, after: null as string | null },
    { kind: 'unbounded' as const, topicID: 'second', after: '001' as string | null },
  ]
  const method = Reflect.get(f.coordinator, 'giveUpOperation')
  expect(method).toBeTypeOf('function')
  const work = Reflect.apply(method, f.coordinator, [handle, scopes, 'skip'])
  await entered.promise
  const secondScope = scopes[1]
  if (secondScope === undefined) throw new Error('Missing second scope')
  secondScope.after = '999'
  secondScope.topicID = 'T2-topic'
  release.resolve()
  await work
  expect((await f.store.exemptions(f.key)).map((row) => row.scope)).toEqual([
    { kind: 'unbounded', topicID: f.topicID, after: null },
    { kind: 'unbounded', topicID: 'second', after: '001' },
  ])
})

test.each(['different transition', 'same selection new generation'] as const)(
  'queued give-up captures A while replacement B owns an independent queue (%s)',
  async (replacement) => {
    const listener = vi.fn()
    const f = await fixture({ onAppDrainAbandoned: listener })
    const entered = defer<void>()
    const release = defer<void>()
    releases.push(release.resolve)
    const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
    const reads = vi.spyOn(f.crypto.pending, 'exemptions')
    let writes = 0
    vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
      await abandon(input)
      if (++writes === 1) {
        entered.resolve()
        await release.promise
      }
    })
    const outcome = (work: Promise<void>) =>
      work.then(
        () => null,
        (error: unknown) => error,
      )
    const first = outcome(f.coordinator.giveUp('skip', { unknownExtent: true }))
    await entered.promise
    const queued = outcome(f.coordinator.giveUp('skip', { unknownExtent: true }))
    let b = { ...f.report, transition: 'B' }
    if (replacement === 'same selection new generation') {
      f.context.admit(b)
      b = { ...f.report }
    }
    expect(f.context.admit(b)).toBeNull()
    f.coordinator.yielded(f.coordinator.selectCandidate('control', b))
    let secondFinished = false
    const second = outcome(f.coordinator.giveUp('skip', { unknownExtent: true })).then((result) => {
      secondFinished = true
      return result
    })
    // B must finish while A's submitted write is still parked.
    await vi.waitFor(async () =>
      expect((await f.store.exemptions(f.key)).map((row) => row.transition)).toEqual(
        replacement === 'same selection new generation'
          ? [f.report.transition]
          : [f.report.transition, b.transition],
      ),
    )
    await vi.waitFor(() => expect(secondFinished).toBe(true))
    expect(await second).toBeNull()
    const readCount = reads.mock.calls.length
    release.resolve()
    expect(await first).toMatchObject({ name: 'AppDrainSupersededError' })
    expect(await queued).toMatchObject({ name: 'AppDrainSupersededError' })
    expect(reads, 'queued stale generation never refreshes the successor').toHaveBeenCalledTimes(
      readCount,
    )
    const noticeCount = replacement === 'same selection new generation' ? 1 : 2
    await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(noticeCount))
    expect(await notices(f.member.peer)).toHaveLength(noticeCount)
  },
)

test('commit then reject retry keeps one durable decision and reports its notice once', async () => {
  const listener = vi.fn()
  const f = await fixture({ onAppDrainAbandoned: listener })
  const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
  const inputs: Array<Parameters<typeof abandon>[0]> = []
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
    inputs.push(structuredClone(input))
    await abandon(input)
    if (inputs.length === 1) throw new Error('committed but acknowledgement lost')
  })
  await expect(skip(f.member.peer, { unknownExtent: true })).rejects.toThrow(
    'committed but acknowledgement lost',
  )
  const rows = await f.store.exemptions(f.key)
  await skip(f.member.peer, { unknownExtent: true })
  expect(inputs[1]).toEqual(inputs[0])
  expect(await f.store.exemptions(f.key)).toEqual(rows)
  const row = rows[0]
  if (row === undefined) throw new Error('Missing committed decision')
  expect(await notices(f.member.peer)).toEqual([{ id: row.id, exemption: row }])
  await vi.waitFor(() => expect(listener).toHaveBeenCalledTimes(1))
})

test('give-up rechecks adoption immediately before the first decision write', async () => {
  let checks = 0
  let armed = false
  const f = await fixture({ isAdopted: async () => armed && ++checks > 1 })
  const write = vi.spyOn(f.crypto.pending, 'abandon')
  armed = true
  await expect(skip(f.member.peer, { unknownExtent: true })).rejects.toThrow('already adopted')
  expect(write, 'no durable decision is submitted after adoption').not.toHaveBeenCalled()
  expect(await notices(f.member.peer)).toEqual([])
})

test('a committed partial give-up interrupts its own in-flight traversal without changing its frontier', async () => {
  const f = await fixture()
  vi.spyOn(f.lane, 'heldFrames').mockReturnValue(
    ['second', 'third'].map((topicID) => ({
      protocol: 'chat',
      topicID,
      position: '001',
      bytes: new Uint8Array([1]),
      segment: null,
    })),
  )
  f.context.admit(f.report)
  const operation = f.capturedOperations.find(
    (operation) => operation.handle === f.coordinator.findOperation(f.report),
  )
  if (operation === undefined) throw new Error('Missing operation')
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  vi.spyOn(traversalModule, 'runDrainAttempt')
    .mockResolvedValue({
      kind: 'failed',
      reason: 'fetch-failed',
      prefixUnknown: false,
    })
    .mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { kind: 'continue', reason: 'budget', frontier: '999', prefixUnknown: false }
    })
  f.coordinator.retryNow()
  await entered.promise
  const item = [...operation.progress.values()][0]
  if (item === undefined) throw new Error('Missing obligation')
  const frontier = item.frontier
  await skip(f.member.peer, { topics: [f.topicID], unknownExtent: true })
  expect(f.member.peer.appDrain()?.topics.map((topic) => topic.topicID)).toEqual([
    'second',
    'third',
  ])
  release.resolve()
  await vi.waitFor(() => expect(operation.execution().running).toBe(false))
  expect(item.frontier, 'the superseded traversal cannot advance an exempted frontier').toBe(
    frontier,
  )
  expect(item.proof.exempted).toBe(true)
  expect(await notices(f.member.peer)).toHaveLength(1)
})

test.each(['skip', 'abandon', 'drop', 'row-free-drop'] as const)(
  'retained AdmissionMissingError owner remains actionable for %s',
  async (action) => {
    const missing = new Error('Missing eviction admission')
    missing.name = 'AdmissionMissingError'
    const f = await fixture({ missingAdmission: missing, select: false })
    await publishCommit({
      authenticator: memoryAuthenticator(f.member.mls),
      hub: f.hub,
      senderDID: 'alice',
      committerDID: 'alice',
      recoverySecret: new Uint8Array(32).fill(117),
      epoch: 1,
    })
    await f.missingEntered.promise
    f.coordinator.selectCandidate('control', f.report)
    f.missingRelease.resolve()
    await vi.waitFor(() => expect(f.coordinator.detail()?.lastError).toBe(missing))
    await expect(f.member.peer.replay()).rejects.toBe(missing)
    expect(f.coordinator.detail()).toMatchObject({ lastError: missing, nextRetryAt: null })
    const closing = vi.spyOn(controlSlot, 'closeControlBuild')
    if (action === 'abandon') {
      await seedBuiltOperation(f.member, buildLedgerCommit(f.member, ['saved']))
      expect((await f.member.control.load()).commitOnce).not.toBeNull()
      await expect(f.member.peer.abandon()).resolves.toBeUndefined()
      expect(closing).toHaveBeenCalledWith(
        expect.anything(),
        { kind: 'abandon' },
        expect.any(Number),
        expect.any(String),
      )
      expect((await f.member.control.load()).commitOnce).toBeNull()
      expect((await f.member.control.load()).operations).toEqual([])
    } else if (action === 'skip') {
      await expect(skip(f.member.peer, { unknownExtent: true })).resolves.toBeUndefined()
    } else if (action === 'drop') {
      f.setOpenFailure()
      vi.spyOn(f.hub, 'fetchTopic').mockImplementation(f.fetch)
      const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
      const payload = await sender.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: {} }),
        aad: encodeAppAAD({ topicID: f.topicID, intent: 'log' }),
      })
      const { sequenceID: position } = await f.hub.publish({
        topicID: f.topicID,
        senderDID: 'alice',
        payload,
        retain: 'log',
      })
      await f.member.peer.retryAppDelivery()
      await vi.waitFor(() =>
        expect(f.lane.heldFrames().map((frame) => frame.position)).toContain(position),
      )
      // Exercise the real lane's abandonFrame callback without the public wrapper's later control reconciliation.
      const dropFrame = Reflect.get(f.lane, 'dropFrame')
      expect(dropFrame).toBeTypeOf('function')
      await expect(Reflect.apply(dropFrame, f.lane, [f.topicID, position])).resolves.toBeUndefined()
      expect(f.lane.heldFrames().map((frame) => frame.position)).not.toContain(position)
    } else {
      await expect(
        f.coordinator.drop({
          frameID: 'failed-frame',
          topicID: 'unrelated',
          position: '001',
        }),
      ).resolves.toBeUndefined()
    }
    const durable = await f.store.listAppDrainNotices()
    expect(durable).toHaveLength(1)
    expect(durable[0]?.exemption).toMatchObject({
      cause: action === 'skip' ? 'skip' : action === 'abandon' ? 'abandon' : 'drop-frame',
      transition: action === 'row-free-drop' ? null : f.report.transition,
      scope: { kind: action === 'skip' || action === 'abandon' ? 'source' : 'occurrence' },
    })
    expect(await f.store.exemptions(f.key)).toHaveLength(action === 'row-free-drop' ? 0 : 1)
  },
)

test('submitted stage releases its hold and settles its occurrence after turn interruption', async () => {
  const f = await fixture()
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const stage = vi.spyOn(f.view, 'stage').mockImplementation(async () => {
    entered.resolve()
    await release.promise
    return 'staged'
  })
  const holder = f.mux.retainedIngress()
  const occurrence = {
    topicID: f.topicID,
    position: '001',
    bytes: new Uint8Array([41, 42]),
    epoch: 1,
  }
  vi.spyOn(traversalModule, 'runDrainAttempt')
    .mockImplementationOnce(async (params) => {
      await params.stage(occurrence)
      return { kind: 'continue', reason: 'budget', frontier: '001', prefixUnknown: false }
    })
    .mockResolvedValue({ kind: 'failed', reason: 'fetch-failed', prefixUnknown: false })
  holder.add({
    topicID: occurrence.topicID,
    logPosition: occurrence.position,
    bytes: occurrence.bytes,
  })
  f.coordinator.retryNow()
  await entered.promise
  const handle = f.coordinator.findOperation(f.report)
  if (handle === undefined) throw new Error('Missing handle')
  // Interrupt without exempting this occurrence: its submitted stage must do the cleanup.
  const operations = f.capturedOperations
  const operation = operations.find((op) => op.handle === handle)
  if (operation === undefined) throw new Error('Missing operation')
  operation.interruptTraversal()
  release.resolve()
  await vi.waitFor(() => expect(operation.execution().running).toBe(false))
  expect(
    holder
      .entries()
      .some(
        (entry) =>
          entry.topicID === occurrence.topicID && entry.logPosition === occurrence.position,
      ),
    'submitted bytes release their retained hold',
  ).toBe(false)
  holder.add({
    topicID: occurrence.topicID,
    logPosition: occurrence.position,
    bytes: occurrence.bytes,
  })
  expect(
    holder
      .entries()
      .some(
        (entry) =>
          entry.topicID === occurrence.topicID && entry.logPosition === occurrence.position,
      ),
    'settled occurrence is not retained again',
  ).toBe(false)
  expect(stage).toHaveBeenCalledTimes(1)
})

test('abandonFrame during traversal preserves progress and the backoff step', async () => {
  const f = await fixture()
  const operation = f.capturedOperations.find(
    (op) => op.handle === f.coordinator.findOperation(f.report),
  )
  if (operation === undefined) throw new Error('Missing operation')
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const resumed = defer<void>()
  const finish = defer<void>()
  releases.push(finish.resolve)
  vi.spyOn(traversalModule, 'runDrainAttempt')
    .mockImplementationOnce(async () => {
      entered.resolve()
      await release.promise
      return { kind: 'continue', reason: 'budget', frontier: '005', prefixUnknown: false }
    })
    .mockImplementationOnce(async () => {
      resumed.resolve()
      await finish.promise
      return { kind: 'failed', reason: 'fetch-failed', prefixUnknown: false }
    })
    .mockResolvedValue({ kind: 'failed', reason: 'fetch-failed', prefixUnknown: false })
  f.coordinator.retryNow()
  await entered.promise
  const before = operation.execution().backoffMs
  await f.coordinator.drop({ frameID: 'dropped', topicID: f.topicID, position: '001' })
  release.resolve()
  await resumed.promise
  expect(operation.execution().backoffMs, 'progress does not add a backoff step').toBe(before)
  expect(
    [...operation.progress.values()][0]?.frontier,
    'drop does not interrupt frontier traversal',
  ).toBe('005')
  expect((await f.store.listAppDrainNotices())[0]?.exemption.cause).toBe('drop-frame')
})

test('row-free drop ignores replacement during exemption refresh', async () => {
  const f = await fixture()
  const read = f.crypto.pending.exemptions.bind(f.crypto.pending)
  vi.spyOn(f.crypto.pending, 'exemptions').mockImplementationOnce(async (key) => {
    f.coordinator.selectCandidate('control', { ...f.report, transition: 'replacement-B' })
    return read(key)
  })
  await expect(
    f.coordinator.drop({ frameID: 'unrelated', topicID: 'row-free', position: '001' }),
  ).resolves.toBeUndefined()
  expect((await f.store.listAppDrainNotices())[0]?.exemption).toMatchObject({
    transition: null,
    cause: 'drop-frame',
  })
  expect(await f.store.exemptions(f.key)).toEqual([])
})

test('drop retry canonicalizes caller property ordering', async () => {
  const f = await fixture()
  const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
  const write = vi
    .spyOn(f.crypto.pending, 'abandon')
    .mockRejectedValueOnce(new Error('ambiguous drop'))
    .mockImplementation(abandon)
  await expect(
    f.coordinator.drop({ frameID: 'frame', topicID: f.topicID, position: '001' }),
  ).rejects.toThrow('ambiguous drop')
  await f.coordinator.drop({ position: '001', topicID: f.topicID, frameID: 'frame' })
  expect(
    write.mock.calls[1]?.[0],
    'retry preserves the decision identity across property order',
  ).toEqual(write.mock.calls[0]?.[0])
  expect(await f.store.listAppDrainNotices()).toHaveLength(1)
})

test.each([
  'adopted',
  'obsolete-source',
  'replaced',
  'cancelled',
  'disposed',
  'failed-then-adopted',
  'failed-then-replaced',
] as const)('give-up still refuses a handle retired as %s', async (reason) => {
  const f = await fixture()
  const handle = f.coordinator.findOperation(f.report)
  if (handle === undefined) throw new Error('Missing handle')
  if (reason === 'failed-then-adopted' || reason === 'failed-then-replaced') {
    f.coordinator.cancel(handle, { error: new Error('fatal A') })
    if (reason === 'failed-then-adopted') {
      let checked = false
      f.coordinator.onRetired((retiring, event) => {
        if (retiring !== handle || event !== 'adopted') return
        checked = true
        expect(
          () => f.coordinator.giveUpOperation(handle, [{ kind: 'source', key: f.key }], 'abandon'),
          'failed owner refuses recovery as soon as adoption removes its slot',
        ).toThrow('App drain selection was superseded')
      })
      vi.spyOn(f.member.mls, 'readEpoch').mockResolvedValue(10)
      await f.coordinator.refreshExemptions()
      expect(checked).toBe(true)
    } else f.coordinator.selectCandidate('control', { ...f.report, transition: 'replacement-B' })
  } else f.coordinator.retire(handle, reason)
  expect(() =>
    f.coordinator.giveUpOperation(handle, [{ kind: 'source', key: f.key }], 'abandon'),
  ).toThrow('App drain selection was superseded')
  expect(await f.store.listAppDrainNotices()).toEqual([])
})

test('control A finishes its captured partial skip while real source B takes an independent turn', async () => {
  const f = await fixture()
  vi.spyOn(f.lane, 'heldFrames').mockReturnValue(
    ['second', 'third'].map((topicID) => ({
      protocol: 'chat',
      topicID,
      position: '001',
      bytes: new Uint8Array([1]),
      segment: null,
    })),
  )
  f.context.admit(f.report)
  const a = f.coordinator.operation(f.report)
  const entered = defer<void>()
  const release = defer<void>()
  releases.push(release.resolve)
  const abandon = f.crypto.pending.abandon.bind(f.crypto.pending)
  let writes = 0
  vi.spyOn(f.crypto.pending, 'abandon').mockImplementation(async (input) => {
    const result = await abandon(input)
    if (++writes === 1) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  const givingUp = f.coordinator.giveUp('skip', {
    topics: [f.topicID, 'second'],
    unknownExtent: true,
  })
  await entered.promise
  const bReport = { ...f.report, transition: 'competing-source-B' }
  const draining = f.member.peer.drainSource(bReport)
  const b = f.coordinator.operation(bReport)
  await vi.waitFor(() =>
    expect(
      f.capturedOperations.find((operation) => operation.handle === b)?.execution().attempts,
    ).toBeGreaterThan(0),
  )
  expect(f.coordinator.candidate('control')).toBe(a)
  f.coordinator.retrySubmission(b, new Error('B retry'))
  release.resolve()
  await givingUp
  expect((await f.store.exemptions(f.key)).map((row) => row.transition)).toEqual([
    f.report.transition,
    f.report.transition,
  ])
  expect(await notices(f.member.peer)).toHaveLength(2)
  expect(f.coordinator.candidate('source')).toBe(b)
  expect(f.coordinator.detail()).toMatchObject({
    transition: bReport.transition,
    nextRetryAt: expect.any(Number),
  })
  f.coordinator.cancel(b)
  await expect(draining).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
})

test('host projection returns to pending source B when later control A covers', async () => {
  const f = await fixture({ select: false })
  const bReport = { ...f.report, transition: 'pending-source-B' }
  const draining = f.member.peer.drainSource(bReport)
  await vi.waitFor(() => expect(f.member.peer.appDrain()?.transition).toBe(bReport.transition))
  const aReport = { ...f.report, evicted: [] }
  const token = f.context.admit(aReport)
  expect(token?.basis).toBe('coverage')
  if (token !== null) f.context.settled?.(token)
  const a = f.coordinator.selectCandidate('control', aReport)
  f.coordinator.yielded(a)
  await vi.waitFor(() =>
    expect(f.capturedOperations.find((operation) => operation.handle === a)?.phase()).toBe(
      'covered',
    ),
  )
  expect(f.member.peer.appDrain()?.transition, 'covered A cannot hide B').toBe(bReport.transition)
  expect(f.member.peer.status()).toMatchObject({
    kind: 'pending-app-drain',
    transition: bReport.transition,
  })
  await skip(f.member.peer, { unknownExtent: true })
  expect((await f.store.exemptions(f.key)).map((row) => row.transition)).toEqual([
    bReport.transition,
  ])
  await expect(draining).resolves.toMatchObject({
    kind: 'exempt',
    exemption: { transition: bReport.transition },
  })
  expect(f.member.peer.appDrain()).toBeNull()
})

test('control abandon captures A while source B is selected last', async () => {
  const f = await fixture()
  const bReport = { ...f.report, transition: 'source-B-survives-abandon' }
  const draining = f.member.peer.drainSource(bReport)
  const b = f.coordinator.operation(bReport)
  await vi.waitFor(() => expect(f.member.peer.appDrain()?.transition).toBe(bReport.transition))
  await f.member.peer.abandon()
  expect(
    (await f.store.exemptions(f.key)).map((row) => row.transition),
    'abandon belongs to control A',
  ).toEqual([f.report.transition])
  expect(f.coordinator.candidate('source')).toBe(b)
  expect(f.member.peer.appDrain()?.transition).toBe(bReport.transition)
  f.coordinator.cancel(b)
  await expect(draining).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
})

test.each(['control-first', 'source-first'] as const)(
  'source give-up exempts B and preserves pending control A (%s)',
  async (order) => {
    const f = await fixture({ select: false })
    const aReport = f.report
    const bReport = { ...f.report, transition: 'give-up-source-B' }
    const startControl = () => {
      expect(f.context.admit(aReport)).toBeNull()
      f.coordinator.yielded(f.coordinator.selectCandidate('control', aReport))
    }
    if (order === 'control-first') startControl()
    const draining = f.member.peer.drainSource(bReport)
    const b = f.coordinator.candidate('source')
    await vi.waitFor(() => expect(f.member.peer.appDrain()?.transition).toBe(bReport.transition))
    if (order === 'source-first') startControl()
    const a = f.coordinator.candidate('control')
    await vi.waitFor(() =>
      expect(f.member.peer.appDrain()?.transition).toBe(
        order === 'control-first' ? bReport.transition : aReport.transition,
      ),
    )
    await giveUpAppDrain(f.member.peer, 'successor')
    expect((await f.store.exemptions(f.key)).map((row) => row.transition)).toEqual([
      bReport.transition,
    ])
    await expect(draining).resolves.toEqual({ kind: 'aborted', reason: 'fenced' })
    expect(f.coordinator.candidate('control')).toBe(a)
    expect(f.capturedOperations.find((operation) => operation.handle === a)?.phase()).toBe(
      'collecting',
    )
    expect(f.capturedOperations.find((operation) => operation.handle === b)?.phase()).toBe('closed')
    expect(f.member.peer.appDrain()?.transition).toBe(aReport.transition)
  },
)

test('refused scoped admit leaves the operation inventory unchanged', async () => {
  const f = await fixture()
  const handle = f.coordinator.operation(f.report)
  const before = f.coordinator.handles()
  expect(() =>
    f.coordinator.contextFor(handle).admit({ ...f.report, transition: 'other-report' }),
  ).toThrow('superseded')
  expect(f.coordinator.handles(), 'refused admit must not register an orphan').toEqual(before)
})

test('later source registration retains shared bytes despite control A exemption', async () => {
  const f = await fixture()
  const holder = f.mux.retainedIngress()
  const frame = { topicID: f.topicID, logPosition: '001', bytes: new Uint8Array([1]) }
  holder.add(frame)
  await f.crypto.pending.abandon({
    exemption: {
      id: 'A-only',
      key: f.key,
      transition: f.report.transition,
      scope: { kind: 'source', key: f.key },
      cause: 'skip',
      at: 1,
    },
  })
  await f.coordinator.refreshExemptions()
  const bReport = { ...f.report, transition: 'later-source-B' }
  const b = f.coordinator.selectCandidate('source', bReport)
  expect(holder.entries(), 'A exemption must not discard the bytes B needs').toContainEqual(frame)
  expect(f.coordinator.contextFor(b).admit(bReport)).toBeNull()
  const operation = f.capturedOperations.find((op) => op.handle === b)
  expect([...(operation?.progress.values() ?? [])].some((item) => !item.proof.complete)).toBe(true)
})

test('settled occurrence inventory stays bounded across operation cycles', async () => {
  const f = await fixture()
  let inventory: Set<unknown> | undefined
  const add = Set.prototype.add
  vi.spyOn(Set.prototype, 'add').mockImplementation(function (this: Set<unknown>, value: unknown) {
    if (typeof value === 'string' && value.startsWith(`["${f.topicID}",`)) inventory = this
    return add.call(this, value)
  })
  vi.spyOn(f.view, 'stage').mockResolvedValue('staged')
  vi.spyOn(traversalModule, 'runDrainAttempt').mockImplementation(async (params) => {
    const occurrence = {
      topicID: f.topicID,
      position: params.obligation.transition,
      bytes: new Uint8Array([1]),
      epoch: 1,
    }
    await params.stage(occurrence)
    return { kind: 'settled', prefixUnknown: false, frontier: occurrence.position }
  })
  for (let i = 0; i < 12; i++) {
    const report = { ...f.report, transition: `cycle-${i}` }
    const handle = f.coordinator.selectCandidate('control', report)
    f.coordinator.yielded(handle)
    const operation = f.capturedOperations.find((op) => op.handle === handle)
    await vi.waitFor(() => expect(operation?.phase()).toBe('covered'))
    f.coordinator.retire(handle, 'adopted')
    expect(inventory, 'staging exercises the settled cache').toBeDefined()
    expect(inventory?.size, 'settled ids leave with their last live obligation').toBe(0)
  }
})

test('host skip reaches an unresolved admitted candidate before its first yield', async () => {
  const f = await fixture({ select: false })
  expect(f.context.admit(f.report)).toBeNull()
  await skip(f.member.peer, { unknownExtent: true })
  expect(await f.store.exemptions(f.key)).toMatchObject([
    { transition: f.report.transition, cause: 'skip' },
  ])
  expect(f.member.peer.appDrain()).toBeNull()
})

test.each(['manual-recovery', 'successor'] as const)(
  '%s without a source candidate leaves pending control A untouched',
  async (cause) => {
    const f = await fixture()
    const a = f.coordinator.candidate('control')
    expect(f.coordinator.candidate('source')).toBeUndefined()
    await giveUpAppDrain(f.member.peer, cause)
    expect(await f.store.exemptions(f.key)).toEqual([])
    expect(await f.store.listAppDrainNotices()).toEqual([])
    expect(f.coordinator.candidate('control')).toBe(a)
    expect(f.member.peer.appDrain()?.transition).toBe(f.report.transition)
  },
)
