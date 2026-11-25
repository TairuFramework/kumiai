import { encodeEventFrame } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import type { Anchor } from '../src/anchor.js'
import { encodeAppAAD } from '../src/app-aad.js'
import {
  type AppCompletionCoverageSource,
  registerAppCompletionCoverage,
} from '../src/app-completion-coverage.js'
import * as appFrame from '../src/app-frame.js'
import {
  type AppDeliveryResumed,
  type AppDeliveryStalled,
  createAppLane,
  frameID,
} from '../src/app-lane.js'
import type { SafetyHold } from '../src/control/safety.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { createDeliveryWalk } from '../src/delivery-walk.js'
import type { Obligation } from '../src/drain-obligations.js'
import { createDrainReservation } from '../src/drain-reservation.js'
import { runDrainAttempt } from '../src/drain-traversal.js'
import { APP_DRAIN_FRAME_BYTES, APP_DRAIN_SOFT_BUDGET_BYTES } from '../src/intake-budget.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { completeTestRecord, createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat } from './fixtures/peer.js'

const position = (n: number) => String(n).padStart(12, '0')
afterEach(() => vi.useRealTimers())

function fixture(
  options: {
    deliveryOwner?: import('../src/record-delivery-owner.js').RecordDeliveryOwner
    deliveryExecutor?: import('../src/record-delivery-executor.js').DeliveryExecutor
    onAnchorRead?: () => void
    groupID?: () => string | undefined
    coverageAdvance?: () => Promise<void>
    captureCoverage?: (source: AppCompletionCoverageSource) => void
    safetyHold?: () => SafetyHold
    segments?: boolean
    claim?: (record: PendingAppFrame, invoke: () => Promise<void>) => Promise<boolean>
    handler?: () => Promise<void>
    onAppDeliveryStalled?: (event: AppDeliveryStalled) => void
    onAppDeliveryResumed?: (event: AppDeliveryResumed) => void
  } = {},
) {
  vi.useFakeTimers()
  const key = { groupID: 'delivery-walk', incarnation: 1 }
  const older = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
  let anchor = options.segments ? { epoch: 2, secret: fakeEpochSecret(2, APP_TOPIC_LABEL) } : older
  let departing = options.segments ? [{ anchor: older, departedAt: 2 }] : []
  const topic = (epoch: number) =>
    protocolTopic({
      secret: fakeEpochSecret(epoch, APP_TOPIC_LABEL),
      epoch,
      protocol: 'chat',
    })
  const rows = new Map<string, PendingAppFrame>()
  const reader = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
    pending: {
      persistOpened: async (_state, record) => {
        rows.set(record.frame.id, record)
      },
      list: async () => [...rows.values()],
      complete: async (id) => {
        rows.delete(id)
      },
    },
  })
  if (options.segments) reader.setEpoch(2)
  const seen: Array<string> = []
  const starts: Array<() => void> = []
  const observers = new Set<(message: StoredMessage, via: 'push' | 'fetch') => void>()
  const messages = new Map<string, Array<StoredMessage>>()
  const heads = new Map<string, string>()
  const gaps = new Set<string>()
  const cursor = createMemoryAppCursorStore()
  const walk = createDeliveryWalk()
  const laneParams = {
    ...testAppLaneParams({
      groupKey: key,
      mux: {
        retainTopic() {},
        onAppFetchAvailable: () => () => {},
        observeIngress: (fn: (message: StoredMessage, via: 'push' | 'fetch') => void) => {
          observers.add(fn)
          return () => observers.delete(fn)
        },
        fetchTopic: async ({
          topicID,
          after,
          limit,
        }: {
          topicID: string
          after?: string
          limit: number
        }) => {
          const log = messages.get(topicID) ?? []
          const page = log
            .filter((message) => after == null || message.sequenceID > after)
            .slice(0, limit)
          for (const message of page) for (const observe of observers) observe(message, 'fetch')
          return {
            messages: page,
            head: heads.get(topicID) ?? log.at(-1)?.sequenceID ?? null,
            oldest: log[0]?.sequenceID ?? null,
            gap: gaps.has(topicID),
          }
        },
      } as never,
      crypto: reader,
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 60,
      appCursorStore: cursor,
      anchor: () => {
        options.onAnchorRead?.()
        return anchor
      },
      departing: () => departing,
      appliedEpoch: () => reader.epoch(),
      safetyHold: options.safetyHold,
      groupID: options.groupID ?? (() => key.groupID),
      scheduleDelivery: (start) => starts.push(start),
      // Tests drive each pull explicitly, including continuations.
      scheduleDrain: async () => {},
      onAppDeliveryStalled: options.onAppDeliveryStalled,
      onAppDeliveryResumed: options.onAppDeliveryResumed,
      ...(options.claim === undefined ? {} : { claimOpened: options.claim }),
      deliver: async (record) => {
        seen.push(record.frame.position)
        await options.handler?.()
      },
    }),
    deliveryWalk: walk,
    deliveryOwner: options.deliveryOwner,
    deliveryExecutor: options.deliveryExecutor,
  }
  if (options.coverageAdvance !== undefined || options.captureCoverage !== undefined)
    registerAppCompletionCoverage(laneParams.completion, (source) => {
      options.captureCoverage?.(source)
      return { advance: options.coverageAdvance ?? (async () => {}), unbind() {} }
    })
  const lane = createAppLane(laneParams)
  onTestFinished(() => lane.dispose())
  const senders = new Map<number, ReturnType<typeof createFakeCrypto>>()
  const senderAt = (epoch: number) => {
    let sender = senders.get(epoch)
    if (sender === undefined) {
      sender = createFakeCrypto({ localDID: 'alice', epoch })
      senders.set(epoch, sender)
    }
    return sender
  }
  const make = async (n: number, segment = 1, epoch = segment): Promise<StoredMessage> => ({
    topicID: topic(segment),
    sequenceID: position(n),
    logPosition: position(n),
    senderDID: 'alice',
    payload: await senderAt(epoch).wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { n } }),
      aad: encodeAppAAD({ topicID: topic(segment), intent: 'log' }),
    }),
  })
  const stage = async (message: StoredMessage, segment = 1) => {
    const id = frameID(message.topicID, message.payload)
    if (!rows.has(id))
      await reader.unwrap({
        bytes: message.payload,
        expectedAAD: encodeAppAAD({ topicID: message.topicID, intent: 'log' }),
        frame: {
          ...key,
          id,
          topicID: message.topicID,
          protocol: 'chat',
          segment,
          position: message.sequenceID,
        },
      })
    const record = rows.get(id)
    if (record === undefined) throw new Error('Missing saved plaintext')
    await lane.restore([record])
    return record
  }
  const workers = async () => {
    for (const start of starts.splice(0)) start()
    await vi.advanceTimersByTimeAsync(0)
  }
  const observe = (message: StoredMessage) => {
    for (const fn of observers) fn(message, 'push')
  }
  const drain = async (log: Array<StoredMessage>) => {
    const reservation = createDrainReservation({
      softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
      frameBytes: APP_DRAIN_FRAME_BYTES,
    })
    reservation.open([], [])
    const obligation: Obligation = {
      key,
      lifecycleGeneration: 1,
      transition: 'retention-eviction',
      protocol: 'chat',
      segmentAnchorEpoch: 1,
      topicID: topic(1),
      evicted: [1],
      occurrences: new Map(),
    }
    try {
      return await runDrainAttempt({
        obligation,
        reservation,
        frontier: position(0),
        deadlineMs: 10_000,
        budget: { pages: 200 },
        fetch: async (after, limit): Promise<HubFetchTopicResult> => ({
          messages: log
            .filter((message) => after == null || message.sequenceID > after)
            .slice(0, limit),
          head: log.at(-1)?.sequenceID ?? null,
          oldest: log[0]?.sequenceID ?? null,
          gap: false,
        }),
        classify: (message) => (reader.frameEpoch(message.payload) === 1 ? 'evicted' : 'skip'),
        stage: async (occurrence) => {
          const message = log.find((message) => message.sequenceID === occurrence.position)
          if (message === undefined) throw new Error('Missing ciphertext')
          await stage(message)
          return 'staged'
        },
      })
    } finally {
      reservation.close()
    }
  }
  return {
    lane,
    mux: laneParams.mux,
    setAnchor: (at: Anchor) => {
      anchor = at
    },
    setDeparting: (value: typeof departing) => {
      departing = value
    },
    walk,
    reader,
    rows,
    seen,
    topic,
    cursor,
    make,
    stage,
    restore: async (record: PendingAppFrame) => {
      rows.set(record.frame.id, record)
      await lane.restore([record])
    },
    workers,
    observe,
    messages,
    heads,
    gaps,
    drain,
  }
}

test('first staged record delivered once walk reaches it', async () => {
  const f = fixture()
  const first = await f.make(10)
  await f.stage(first)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  expect(f.cursor.stored(f.topic(1))).toBeNull()
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(f.rows.size).toBe(0)
})

test('staged record not handled before its prefix', async () => {
  const f = fixture()
  const prefix = await f.make(10, 1, 3)
  const staged = await f.make(20)
  await f.stage(staged)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.messages.set(f.topic(1), [prefix, staged])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([])
  f.reader.setEpoch(3)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10), position(20)])
})

test('later segment waits for older segment frontier', async () => {
  const f = fixture({ segments: true })
  const p10 = await f.make(10)
  const p20 = await f.make(20)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p10])
  f.heads.set(f.topic(1), position(20))
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(f.rows.has(frameID(q5.topicID, q5.payload))).toBe(true)
  f.messages.set(f.topic(1), [p10, p20])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10), position(20), position(5)])
})

test('observation at p30 above an older frontier withdraws q5', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  f.observe(p30)
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.messages.set(f.topic(1), [p20, p30])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(30), position(5)])
})

test('dispatch rechecks version after async claim', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  let held = false
  const f = fixture({
    segments: true,
    claim: async (record, invoke) => {
      if (record.frame.segment === 2 && !held) {
        held = true
        entered.resolve()
        await release.promise
      }
      await invoke()
      return true
    },
  })
  onTestFinished(() => release.resolve())
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  await entered.promise
  f.observe(p30)
  release.resolve()
  await f.lane.idle()
  expect(f.seen).toEqual([position(20)])
  expect(f.rows.has(frameID(q5.topicID, q5.payload))).toBe(true)
  f.messages.set(f.topic(1), [p20, p30])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(30), position(5)])
})

test('more than 1000 future frames before old ones still deliver in order', async () => {
  const f = fixture()
  const log = await Promise.all(
    Array.from({ length: 1_003 }, (_, i) => f.make(i + 1, 1, i < 1_001 ? 3 : 1)),
  )
  expect(await f.drain(log)).toMatchObject({ kind: 'settled' })
  expect(f.rows.size).toBe(2)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.messages.set(f.topic(1), log)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([])
  expect(f.rows.size).toBe(2)
  f.reader.setEpoch(3)
  for (let pass = 0; pass < 5; pass++) {
    await f.lane.deliver()
    await f.workers()
  }
  expect(f.seen).toEqual(Array.from({ length: 1_003 }, (_, i) => position(i + 1)))
})

test('stalled handler with more than 1000 occurrences does not block the barrier', async () => {
  const release = defer<void>()
  const f = fixture({ handler: () => release.promise })
  onTestFinished(() => release.resolve())
  const log = await Promise.all(Array.from({ length: 1_001 }, (_, i) => f.make(i + 1)))
  expect(await f.drain(log)).toMatchObject({ kind: 'settled' })
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.messages.set(f.topic(1), log)
  for (let pass = 0; pass < 3; pass++) {
    await f.lane.deliver()
    await f.workers()
  }
  expect(f.seen).toEqual([position(1)])
  expect(await f.drain(log)).toMatchObject({ kind: 'settled', frontier: position(1_001) })
  expect(f.rows.size).toBe(1_001)
  expect(f.cursor.stored(f.topic(1))).toBeNull()
  expect(f.seen).toEqual([position(1)])
  release.resolve()
  await f.lane.idle()
})

test('an observation between eligibility selection and claim withdraws dispatch', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  const eligible = f.walk.eligible
  let observed = false
  vi.spyOn(f.walk, 'eligible').mockImplementation((record) => {
    const result = eligible(record)
    if (record.frame.segment === 2 && !observed) {
      observed = true
      queueMicrotask(() => f.observe(p30))
    }
    return result
  })
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.messages.set(f.topic(1), [p20, p30])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(30), position(5)])
})

test('a frontier fixes its head until explicitly withdrawn', async () => {
  const f = fixture({ segments: true })
  const q5 = await f.stage(await f.make(5, 2), 2)
  const older = {
    groupID: 'delivery-walk',
    incarnation: 1,
    protocol: 'chat',
    anchorEpoch: 1,
    topicID: f.topic(1),
  }
  f.walk.traversed(f.topic(2), position(5))
  expect(f.walk.frontier(older)).toBeNull()
  expect(f.walk.eligible(q5)).toBe(false)
  f.walk.fetched(f.topic(1), position(20))
  f.walk.traversed(f.topic(1), position(10))
  expect(f.walk.frontier(older)).toEqual({ head: position(20), complete: false })
  f.walk.fetched(f.topic(1), position(30))
  f.walk.traversed(f.topic(1), position(20))
  expect(f.walk.frontier(older)).toEqual({ head: position(20), complete: true })
  expect(f.walk.eligible(q5)).toBe(true)
  const version = f.walk.version()
  f.walk.withdraw(older)
  expect(f.walk.version()).toBeGreaterThan(version)
  expect(f.walk.frontier(older)).toBeNull()
  expect(f.walk.eligible(q5)).toBe(false)
})

test('older incarnations precede newer incarnations even with a larger anchor epoch', async () => {
  const f = fixture()
  const record = await f.stage(await f.make(5))
  const later = { ...record, frame: { ...record.frame, incarnation: 2 } }
  const walk = createDeliveryWalk()
  walk.register({
    groupID: 'delivery-walk',
    incarnation: 1,
    protocol: 'chat',
    anchorEpoch: 20,
    topicID: 'older-incarnation',
  })
  walk.register({
    groupID: 'delivery-walk',
    incarnation: 2,
    protocol: 'chat',
    anchorEpoch: 1,
    topicID: f.topic(1),
  })
  walk.traversed(f.topic(1), position(5))
  expect(walk.eligible(later)).toBe(false)
  walk.fetched('older-incarnation', position(10))
  walk.traversed('older-incarnation', position(10))
  expect(walk.eligible(later)).toBe(true)
})

test('a validated empty older segment releases later delivery', async () => {
  const f = fixture({ segments: true })
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(5)])
})

test('a new older occurrence below the frontier also withdraws later delivery', async () => {
  const f = fixture({ segments: true })
  const p10 = await f.make(10)
  const p20 = await f.make(20)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  f.observe(p10)
  await f.workers()
  expect(f.seen).toEqual([])
  await f.stage(p10)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10), position(20), position(5)])
})

test('an older observation does not recall a handler already dispatched', async () => {
  const release = defer<void>()
  const f = fixture({ segments: true, handler: () => release.promise })
  onTestFinished(() => release.resolve())
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(5)])
  f.observe(p30)
  release.resolve()
  await f.lane.idle()
  expect(f.rows.has(frameID(q5.topicID, q5.payload))).toBe(false)
  expect(f.seen).toEqual([position(5)])
})

test('a loaded durable cursor settles an occurrence observed before cursor loading', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const q5 = await f.make(5, 2)
  await f.cursor.save({ topicID: f.topic(1), position: position(20) })
  await f.stage(q5, 2)
  f.observe(p20)
  f.heads.set(f.topic(1), position(20))
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(5)])
  expect(f.cursor.history(f.topic(1))).toEqual([position(20)])
})

test('claimed local sender metadata cannot preserve an older eligibility frontier', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  f.observe({ ...p30, senderDID: 'bob' })
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.messages.set(f.topic(1), [p20, p30])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(30), position(5)])
})

test('a reported gap proves a staged prefix without advancing completion', async () => {
  const f = fixture()
  await f.cursor.save({ topicID: f.topic(1), position: position(0) })
  await f.stage(await f.make(10))
  f.heads.set(f.topic(1), position(20))
  f.gaps.add(f.topic(1))
  await f.lane.deliver()
  expect(f.cursor.history(f.topic(1))).toEqual([position(0)])
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(f.rows.size).toBe(0)
  expect(f.cursor.history(f.topic(1))).toEqual([position(0)])
})

test('terminal plaintext dispatch starts while a cancelled pull still loads its cursor', async () => {
  const f = fixture()
  await f.stage(await f.make(10))
  const entered = defer<void>()
  const release = defer<string | null>()
  onTestFinished(() => release.resolve(null))
  vi.spyOn(f.cursor, 'load').mockImplementation(async () => {
    entered.resolve()
    return release.promise
  })
  const pulling = f.lane.deliver()
  try {
    await entered.promise
    f.lane.stopOpening({ committed: true })
    await f.workers()
    expect(f.seen).toEqual([position(10)])
  } finally {
    release.resolve(null)
    await pulling
    await f.lane.idle()
  }
})

test('stopping opening without commit proof keeps saved plaintext held', async () => {
  const f = fixture()
  await f.stage(await f.make(10))
  f.lane.stopOpening()
  await f.workers()
  expect(f.seen, 'stopOpening has no default plaintext-only grant').toEqual([])
  expect(f.rows.size).toBe(1)
  f.lane.stopOpening({ committed: true })
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(f.rows.size).toBe(0)
})

test('an anchor replaced after construction cannot strand a later segment', async () => {
  const f = fixture()
  const replacement = { epoch: 1, secret: fakeEpochSecret(11, APP_TOPIC_LABEL) }
  f.setAnchor(replacement)
  f.lane.reset()
  f.setDeparting([{ anchor: replacement, departedAt: 2 }])
  f.setAnchor({ epoch: 2, secret: fakeEpochSecret(2, APP_TOPIC_LABEL) })
  f.reader.setEpoch(2)
  f.lane.reset()
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(5)])
  expect(f.rows.size).toBe(0)
})

test('a never-pulled expired segment cannot block later delivery', async () => {
  const f = fixture({ segments: true })
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(2), [q5])
  f.reader.setEpoch(34)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(5)])
  expect(f.rows.size).toBe(0)
})

test('a gap clears an observed older occurrence pruned by the hub', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  f.observe(p30)
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.messages.set(f.topic(1), [])
  f.heads.set(f.topic(1), position(30))
  f.gaps.add(f.topic(1))
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(5)])
  expect(f.rows.size).toBe(0)
})

test('walking past an observed position without its ID clears the occurrence', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  const p30 = await f.make(30)
  const p40 = await f.make(40)
  const q5 = await f.make(5, 2)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  // This push is never stored by the hub.
  f.observe(p30)
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.messages.set(f.topic(1), [p20, p40])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(40), position(5)])
  expect(f.rows.size).toBe(0)
})

test('a validated empty frontier is distinct from an unvalidated frontier', () => {
  const walk = createDeliveryWalk()
  const segment = {
    groupID: 'empty',
    incarnation: 1,
    protocol: 'chat',
    anchorEpoch: 1,
    topicID: 'p',
  }
  walk.register(segment)
  expect(walk.frontier(segment)).toBeNull()
  walk.fetched('p', null)
  expect(walk.frontier(segment)).toEqual({ head: null, complete: true })
})

test('settling unknown IDs and repeated fetches do not invalidate eligibility', () => {
  const walk = createDeliveryWalk()
  const segment = {
    groupID: 'version',
    incarnation: 1,
    protocol: 'chat',
    anchorEpoch: 1,
    topicID: 'p',
  }
  walk.register(segment)
  walk.fetched('p', position(20))
  walk.traversed('p', position(20))
  const version = walk.version()
  walk.settled('p', 'already-settled')
  walk.settled('absent', 'never-observed')
  walk.fetched('p', position(30))
  walk.traversed('p', position(20))
  walk.register(segment, position(20))
  expect(walk.version()).toBe(version)
})

test('sustained unrelated traffic does not starve an eligible record during its claim', async () => {
  let claims = 0
  const f = fixture({
    claim: async (_record, invoke) => {
      claims++
      if (claims <= 4) {
        f.walk.register({
          groupID: 'unrelated',
          incarnation: 1,
          protocol: 'other',
          anchorEpoch: 1,
          topicID: 'other',
        })
        f.walk.fetched('other', position(claims))
        f.walk.traversed('other', position(claims))
        f.walk.settled('other', `traffic-${claims}`)
      }
      await invoke()
      return true
    },
  })
  const p10 = await f.make(10)
  await f.stage(p10)
  f.messages.set(f.topic(1), [p10])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(claims).toBe(1)
  expect(f.rows.size).toBe(0)
})

test('an expired staged segment retains its proven prefix until completion', async () => {
  const f = fixture({ segments: true })
  const p20 = await f.make(20)
  await f.stage(p20)
  f.messages.set(f.topic(1), [p20])
  await f.lane.deliver()
  const fetch = vi.spyOn(f.mux, 'fetchTopic')
  f.reader.setEpoch(34)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  expect(f.rows.size).toBe(0)
  expect(fetch.mock.calls.some(([request]) => request.topicID === f.topic(1))).toBe(false)
})

test('a never-pulled restored segment obtains a bounded walk independently of active anchors', async () => {
  const f = fixture()
  const p20 = await f.make(20)
  await f.stage(p20)
  f.setAnchor({ epoch: 34, secret: fakeEpochSecret(34, APP_TOPIC_LABEL) })
  f.reader.setEpoch(34)
  f.lane.reset()
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  f.messages.set(f.topic(1), [p20])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  expect(f.rows.size).toBe(0)
})

test('unusable restored plaintext is exempt from the walk', async () => {
  const f = fixture()
  const record = completeTestRecord(
    {
      frame: {
        id: 'unusable',
        topicID: f.topic(1),
        protocol: 'chat',
        segment: 1,
        position: position(10),
      },
      payload: new Uint8Array([123]),
      senderDID: 'alice',
    },
    { groupID: 'delivery-walk', incarnation: 1 },
    'chat/posted',
    1,
  )
  await f.restore(record)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.rows.size).toBe(0)
  expect(f.lane.pendingRecords()).toEqual([])
})

test.each(['fork-halted', 'recovery-unavailable'] as const)(
  'restored opened plaintext remains deliverable under %s',
  async (reason) => {
    const f = fixture({ safetyHold: () => reason })
    await f.stage(await f.make(10))
    f.lane.retryDelivery()
    await f.workers()
    expect(f.seen).toEqual([position(10)])
    expect(f.rows.size).toBe(0)
  },
)

test('a gap cannot settle sealed bytes still held locally', async () => {
  const f = fixture({ segments: true })
  const future = await f.make(30, 1, 3)
  const q5 = await f.make(5, 2)
  const saved = await f.stage(q5, 2)
  f.messages.set(f.topic(1), [future])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  f.messages.set(f.topic(1), [])
  f.heads.set(f.topic(1), position(40))
  f.gaps.add(f.topic(1))
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([])
  expect(f.walk.eligible(saved)).toBe(false)
  expect(f.lane.heldFrames().map((frame) => frame.position)).toEqual([position(30)])
  f.reader.setEpoch(3)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(30), position(5)])
})

test('a stale claim waits for a worker wake when earlier saved plaintext arrives', async () => {
  let claims = 0
  const f = fixture({
    claim: async (_record, invoke) => {
      if (++claims === 1) await f.stage(await f.make(5))
      await invoke()
      return true
    },
  })
  const p10 = await f.make(10)
  await f.stage(p10)
  f.messages.set(f.topic(1), [p10])
  await f.lane.deliver()
  await f.workers()
  await vi.advanceTimersByTimeAsync(1)
  expect(f.seen).toEqual([])
  expect(claims).toBe(1)
  expect(f.rows.size).toBe(2)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([position(5), position(10)])
  expect(f.rows.size).toBe(0)
})

test.each([null, position(10)])(
  'an empty hub with head %s traverses saved plaintext and releases later segments',
  async (head) => {
    const f = fixture({ segments: true })
    await f.cursor.save({ topicID: f.topic(1), position: position(0) })
    const p20 = await f.stage(await f.make(20))
    const q5 = await f.make(5, 2)
    await f.stage(q5, 2)
    if (head !== null) f.heads.set(f.topic(1), head)
    f.messages.set(f.topic(2), [q5])
    await f.lane.deliver()
    expect(f.walk.eligible(p20)).toBe(true)
    expect(f.cursor.history(f.topic(1))).toEqual([position(0)])
    await f.workers()
    expect(f.seen).toEqual([position(20), position(5)])
    expect(f.rows.size).toBe(0)
    expect(f.cursor.history(f.topic(1))).toEqual([position(0)])
  },
)

test('unknown-protocol restored records remain pending without registering a walk segment', async () => {
  const f = fixture()
  const record = completeTestRecord(
    {
      frame: {
        id: 'unknown',
        topicID: 'unserved-topic',
        protocol: 'unserved',
        segment: 1,
        position: position(10),
      },
      payload: encodeEventFrame({ prc: 'unserved/posted', data: {} }),
      senderDID: 'alice',
    },
    { groupID: 'delivery-walk', incarnation: 1 },
    'unserved/posted',
    1,
  )
  await f.restore(record)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.walk.topics()).not.toContain('unserved-topic')
  expect(f.lane.pendingRecords()).toEqual([record])
  expect(f.rows.has(record.frame.id)).toBe(true)
  await f.lane.dropFrame(record.frame.topicID, record.frame.position)
  expect(f.rows.size).toBe(0)
})

test.each([null, position(10)])(
  'unreachable saved record reports missing log and releases later records (head=%s)',
  async (head) => {
    const notice = vi.fn()
    const resumed = vi.fn()
    const f = fixture({
      segments: true,
      onAppDeliveryStalled: notice,
      onAppDeliveryResumed: resumed,
    })
    const saved = await f.stage(await f.make(20))
    const later = await f.make(5, 2)
    await f.stage(later, 2)
    if (head !== null) f.heads.set(f.topic(1), head)
    f.messages.set(f.topic(2), [later])
    await f.lane.deliver()
    await f.workers()
    expect(f.seen).toEqual([position(20), position(5)])
    expect(f.rows.size).toBe(0)
    expect(notice).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: 'chat',
        topicID: saved.frame.topicID,
        position: position(20),
        reason: 'missing-log',
      }),
    )
    expect(notice).toHaveBeenCalledTimes(1)
    expect(resumed).toHaveBeenCalledTimes(1)
    expect(resumed).toHaveBeenCalledWith(
      expect.objectContaining({
        protocol: 'chat',
        topicID: saved.frame.topicID,
        position: position(20),
        settlement: 'resumed',
      }),
    )
  },
)

test('completion releases a withdrawn expired frontier without another pull', async () => {
  const release = defer<void>()
  let calls = 0
  const f = fixture({
    segments: true,
    handler: async () => {
      if (++calls === 1) await release.promise
    },
  })
  onTestFinished(() => release.resolve())
  const p20 = await f.make(20)
  const q5 = await f.make(5, 2)
  await f.stage(p20)
  await f.stage(q5, 2)
  f.messages.set(f.topic(1), [p20])
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20)])
  f.reader.setEpoch(34)
  f.observe(await f.make(30))
  await f.lane.deliver()
  release.resolve()
  await f.lane.idle()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(5)])
  expect(f.rows.size).toBe(0)
})

test('completion after disposal does not reevaluate source anchors', async () => {
  const release = defer<void>()
  let closed = false
  let readsAfterClose = 0
  const f = fixture({
    handler: () => release.promise,
    onAnchorRead: () => {
      if (closed) readsAfterClose++
    },
  })
  onTestFinished(() => release.resolve())
  const first = await f.make(10)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  f.lane.dispose()
  closed = true
  release.resolve()
  await f.workers()
  await f.lane.idle()
  expect(readsAfterClose).toBe(0)
  expect(f.rows.size).toBe(0)
})

test.each(['fork-halted', 'recovery-unavailable'] as const)(
  'restored plaintext under %s still waits for earlier sealed bytes',
  async (reason) => {
    let hold: SafetyHold = null
    const f = fixture({ safetyHold: () => hold })
    const p10 = await f.make(10, 1, 3)
    const p20 = await f.make(20)
    await f.stage(p20)
    f.messages.set(f.topic(1), [p10, p20])
    await f.lane.deliver()
    await f.workers()
    expect(f.seen).toEqual([])
    expect(f.lane.heldFrames().map((frame) => frame.position)).toEqual([position(10)])
    hold = reason
    f.lane.retryDelivery()
    await f.workers()
    expect(f.seen).toEqual([])
    expect(f.rows.size).toBe(1)
    hold = null
    f.reader.setEpoch(3)
    await f.lane.deliver()
    await f.workers()
    expect(f.seen).toEqual([position(10), position(20)])
    expect(f.rows.size).toBe(0)
  },
)

test('a late restore retry does not exempt a live pending record under a hold', async () => {
  let hold: SafetyHold = null
  const f = fixture({ segments: true, safetyHold: () => hold })
  const p20 = await f.make(20)
  const q5 = await f.make(5, 2)
  f.heads.set(f.topic(1), position(20))
  f.messages.set(f.topic(2), [q5])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([])
  const record = f.lane.pendingRecords()[0]
  expect(record?.frame.id).toBe(frameID(q5.topicID, q5.payload))
  if (record === undefined) throw new Error('Missing live pending record')
  await f.lane.restore([record])
  hold = 'fork-halted'
  f.lane.retryDelivery()
  await f.workers()
  expect(f.seen).toEqual([])
  expect(f.rows.size).toBe(1)
  hold = null
  f.messages.set(f.topic(1), [p20])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(20), position(5)])
  expect(f.rows.size).toBe(0)
})

test('restore classifies fixed exemptions once without rescanning active pending segments on ingress', async () => {
  const f = fixture()
  const log = await Promise.all(Array.from({ length: 32 }, (_, i) => f.make(i + 1)))
  const records = []
  for (const message of log) records.push(await f.stage(message))
  const decode = vi.spyOn(appFrame, 'decodeAppEventPlaintext')
  const eligible = vi.spyOn(f.walk, 'eligible')
  try {
    // Retrying restoration and receiving fresh traffic must reuse the saved classification.
    await f.lane.restore(records)
    for (let i = 0; i < 16; i++) f.observe(await f.make(100 + i))
    expect(decode.mock.calls.length).toBe(0)
    expect(eligible).not.toHaveBeenCalled()
    expect(f.lane.pendingRecords()).toHaveLength(32)
    f.messages.set(f.topic(1), log)
    await f.lane.deliver()
    await f.workers()
    expect(f.seen).toEqual(log.map((message) => message.sequenceID))
    expect(f.rows.size).toBe(0)
    // Completion must not reintroduce backlog-wide classification scans.
    expect(decode.mock.calls.length).toBeLessThanOrEqual(records.length)
  } finally {
    decode.mockRestore()
    eligible.mockRestore()
  }
})

test('restored plaintext classification is reused outside the active anchor window', async () => {
  const f = fixture()
  const log = await Promise.all(Array.from({ length: 16 }, (_, i) => f.make(i + 1)))
  for (const message of log) await f.stage(message)
  f.setAnchor({ epoch: 34, secret: fakeEpochSecret(34, APP_TOPIC_LABEL) })
  f.reader.setEpoch(34)
  f.lane.reset()
  const decode = vi.spyOn(appFrame, 'decodeAppEventPlaintext')
  try {
    for (let i = 0; i < 16; i++) f.observe(await f.make(100 + i, 34))
    expect(decode.mock.calls.length).toBe(0)
    f.messages.set(f.topic(1), log)
    await f.lane.deliver()
    await f.workers()
    expect(f.seen).toEqual(log.map((message) => message.sequenceID))
    expect(f.rows.size).toBe(0)
    expect(decode.mock.calls.length).toBeLessThanOrEqual(log.length)
  } finally {
    decode.mockRestore()
  }
})

test('unusable restored plaintext still waits for earlier sealed bytes', async () => {
  const f = fixture()
  const p10 = await f.make(10, 1, 3)
  f.messages.set(f.topic(1), [p10])
  await f.lane.deliver()
  const record = completeTestRecord(
    {
      frame: {
        id: 'unusable-after-sealed',
        topicID: f.topic(1),
        protocol: 'chat',
        segment: 1,
        position: position(20),
      },
      payload: new Uint8Array([123]),
      senderDID: 'alice',
    },
    { groupID: 'delivery-walk', incarnation: 1 },
    'chat/posted',
    1,
  )
  await f.restore(record)
  f.lane.retryDelivery()
  await f.workers()
  expect(f.rows.has(record.frame.id)).toBe(true)
  f.reader.setEpoch(3)
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10), position(20)])
  expect(f.rows.size).toBe(0)
})

test('blind I3 live: retry errors are visible, joins reject, and recovery clears the stall', async () => {
  const failure = new Error('claim backend unavailable')
  let blocked = true
  let currentFailure = failure
  const stalled = vi.fn()
  const resumed = vi.fn()
  const f = fixture({
    claim: async (_record, invoke) => {
      if (blocked) throw currentFailure
      await invoke()
      return true
    },
    onAppDeliveryStalled: stalled,
    onAppDeliveryResumed: resumed,
  })
  await f.stage(await f.make(1))
  f.lane.stopOpening({ committed: true })
  const joining = f.lane.completeOpened().then(
    () => null,
    (error: unknown) => error,
  )
  await f.workers()
  expect(stalled).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
  expect(await joining).toBe(failure)
  expect(f.rows.size).toBe(1)
  currentFailure = new Error('claim failed again')
  await vi.advanceTimersByTimeAsync(1000)
  expect(stalled).toHaveBeenLastCalledWith(expect.objectContaining({ error: currentFailure }))
  blocked = false
  await vi.advanceTimersByTimeAsync(2000)
  await f.lane.completeOpened()
  expect(f.rows.size).toBe(0)
  expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ settlement: 'resumed' }))
})

test('blind I3 live completion: a failed cursor save retains its retry and clears on recovery', async () => {
  const failure = new Error('cursor backend unavailable')
  let blocked = true
  const stalled = vi.fn()
  const resumed = vi.fn()
  const handler = vi.fn(async () => {})
  const advance = vi.fn(async () => {
    if (handler.mock.calls.length > 0 && blocked) throw failure
  })
  const f = fixture({
    handler,
    coverageAdvance: advance,
    onAppDeliveryStalled: stalled,
    onAppDeliveryResumed: resumed,
  })
  const record = await f.stage(await f.make(1))
  f.lane.stopOpening({ committed: true })
  f.lane.retryDelivery()
  await f.workers()
  expect(stalled).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
  await expect(f.lane.idle()).rejects.toBe(failure)
  expect(f.lane.pendingRecords(), 'projection removal does not wait for health recovery').toEqual(
    [],
  )
  expect(f.lane.deliveryOwner.status(record.frame.id)?.lifecycle).toMatchObject({
    kind: 'active',
    phase: 'finishing',
    failure: { error: failure },
  })
  blocked = false
  await vi.advanceTimersByTimeAsync(1000)
  expect(resumed).toHaveBeenCalledWith(expect.objectContaining({ settlement: 'resumed' }))
  await expect(f.lane.idle()).resolves.toBeUndefined()
  expect(handler).toHaveBeenCalledTimes(1)
  expect(f.rows.size).toBe(0)
})

test('r1 cold completion: removing a previously failed record clears its error and stall', async () => {
  let coverage: AppCompletionCoverageSource | undefined
  const failure = new Error('live handler unavailable')
  const stalled = vi.fn()
  const resumed = vi.fn()
  const f = fixture({
    captureCoverage: (source) => {
      coverage = source
    },
    claim: async () => {
      throw failure
    },
    onAppDeliveryStalled: stalled,
    onAppDeliveryResumed: resumed,
  })
  const record = await f.stage(await f.make(1))
  f.lane.stopOpening({ committed: true })
  f.lane.retryDelivery()
  await f.workers()
  expect(stalled).toHaveBeenCalledWith(expect.objectContaining({ error: failure }))
  await expect(f.lane.completeOpened()).rejects.toBe(failure)
  // Another owner commits canonical completion and notifies the live coverage participant.
  f.rows.delete(record.frame.id)
  if (coverage === undefined) throw new Error('Missing completion coverage participant')
  coverage.committed([record.frame.id], [])
  await vi.advanceTimersByTimeAsync(0)
  expect(f.lane.pendingRecords()).toEqual([])
  expect(resumed).toHaveBeenCalledTimes(1)
  await expect(f.lane.completeOpened()).resolves.toBeUndefined()
  expect(stalled).toHaveBeenCalledTimes(1)
})

test('task4 lane actions cannot clear authoritative delivery health', async () => {
  const failure = new Error('persistent handler failure')
  const resumed = vi.fn()
  const f = fixture({
    handler: async () => {
      throw failure
    },
    onAppDeliveryResumed: resumed,
  })
  const record = await f.stage(await f.make(1))
  f.lane.stopOpening({ committed: true })
  await f.workers()
  await expect(f.lane.idle()).rejects.toBe(failure)
  f.lane.retryDelivery()
  f.lane.reset()
  f.setAnchor({ epoch: 40, secret: fakeEpochSecret(40, APP_TOPIC_LABEL) })
  await f.lane.deliver()
  await f.lane.handoffOpened()
  expect(f.lane.deliveryOwner.status(record.frame.id)?.lifecycle).toMatchObject({
    kind: 'active',
    failure: { error: failure },
  })
  await expect(f.lane.idle()).rejects.toBe(failure)
  expect(resumed).not.toHaveBeenCalled()
})

test('task4 owner notices preserve fingerprints latest errors reentrancy and late replay', async () => {
  const notices: Array<AppDeliveryStalled> = []
  let reenter: (() => void) | undefined
  const f = fixture({
    onAppDeliveryStalled: (notice) => {
      expect(Object.isFrozen(notice)).toBe(true)
      notices.push(notice)
      const next = reenter
      reenter = undefined
      next?.()
    },
  })
  const record = await f.stage(await f.make(1))
  const owner = f.lane.deliveryOwner
  const fail = (error: Error) => {
    const token = owner.beginDispatch(record.frame.id, () => true)
    if (!token) throw new Error('Missing test dispatch')
    owner.attemptFailed(token, error, Date.now() + 1000)
  }
  const changed = new Error('second fingerprint')
  reenter = () => fail(changed)
  fail(new Error('first fingerprint'))
  expect(notices.map((notice) => notice.error.message)).toEqual([
    'first fingerprint',
    'second fingerprint',
  ])
  const latest = new Error('second fingerprint')
  fail(latest)
  expect(notices).toHaveLength(2)
  expect(owner.status(record.frame.id)?.lifecycle).toMatchObject({ failure: { error: latest } })
  changed.message = 'third fingerprint'
  fail(changed)
  expect(notices).toHaveLength(3)
  const late = vi.fn()
  const replay = fixture({
    deliveryOwner: owner,
    deliveryExecutor: f.lane.deliveryExecutor,
    onAppDeliveryStalled: late,
  })
  expect(replay.lane.deliveryOwner).toBe(owner)
  expect(late).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error: changed }))
})

test('task4 persistent live reads reject fresh health joins without cancelling retry ownership', async () => {
  const handler = vi.fn(async () => {})
  const f = fixture({ handler })
  await f.stage(await f.make(1))
  f.lane.stopOpening({ committed: true })
  const failure = new Error('pending provider read unavailable')
  const pending = f.reader.pending
  if (!pending) throw new Error('Missing pending fixture')
  const read = vi.spyOn(pending, 'list').mockRejectedValue(failure)
  f.lane.retryDelivery()
  await f.workers()
  await expect(f.lane.idle()).rejects.toBe(failure)
  await expect(f.lane.completeOpened()).rejects.toBe(failure)
  expect(handler).not.toHaveBeenCalled()
  read.mockRestore()
  await vi.advanceTimersByTimeAsync(1000)
  await f.lane.completeOpened()
  expect(handler).toHaveBeenCalledTimes(1)
  expect(f.rows.size).toBe(0)
})

test('task4 settled delivery survives index removal without reopening retained ciphertext', async () => {
  const f = fixture()
  const message = await f.make(1)
  const record = await f.stage(message)
  f.messages.set(f.topic(1), [message])
  await f.lane.deliver()
  await f.workers()
  expect(f.lane.deliveryOwner.isSettled(record.frame.id)).toBe(true)
  expect(f.lane.pendingRecords()).toEqual([])
  expect(f.rows.size).toBe(0)
  const opens = f.reader.starts.unwrap
  const pending = f.reader.pending
  if (!pending) throw new Error('Missing pending fixture')
  const list = vi.spyOn(pending, 'list')
  const obligation: Obligation = {
    key: { groupID: 'delivery-walk', incarnation: 1 },
    lifecycleGeneration: 1,
    transition: 'retention-eviction',
    protocol: 'chat',
    segmentAnchorEpoch: 1,
    topicID: message.topicID,
    evicted: [1],
    occurrences: new Map(),
  }
  expect(
    await f.lane.retentionDrain().stage(obligation, {
      topicID: message.topicID,
      position: message.sequenceID,
      bytes: message.payload,
      epoch: 1,
    }),
  ).toBe('settled')
  expect(list, 'settled owner evidence replaces the vanished pending index').not.toHaveBeenCalled()
  expect(f.reader.starts.unwrap, 'delivered ciphertext must not reopen').toBe(opens)
})

test('live intake yields through its timer while preparation can drive the selected turn', async () => {
  const handler = vi.fn(async () => {})
  const f = fixture({ handler })
  const first = await f.make(1)
  await f.stage(first)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  const timers = vi.spyOn(globalThis, 'setTimeout')
  f.lane.retryDelivery()
  expect(
    timers.mock.calls.some(([, delay]) => delay === 0),
    'live intake must yield before handler admission',
  ).toBe(true)
  expect(handler).not.toHaveBeenCalled()
  expect(await f.lane.prepareOpenedDrain()).toEqual({ remaining: 0 })
  expect(handler).toHaveBeenCalledOnce()
  await f.workers()
  expect(handler).toHaveBeenCalledOnce()
})

test.each(['record', 'discovery'] as const)(
  'owner notices wait for the peer group address instead of exposing its registry key: %s',
  async (kind) => {
    let address: string | undefined
    const stalled = vi.fn()
    const f = fixture({ groupID: () => address, onAppDeliveryStalled: stalled })
    const record = await f.stage(await f.make(1))
    if (kind === 'record') {
      const token = f.lane.deliveryOwner.beginDispatch(record.frame.id, () => true)
      if (!token) throw new Error('Missing dispatch attempt')
      f.lane.deliveryOwner.attemptFailed(
        token,
        new Error('before source startup'),
        Date.now() + 1000,
      )
    } else
      f.lane.deliveryOwner.discoveryFailed(
        'chat',
        f.lane.deliveryOwner.version(),
        new Error('before source startup'),
      )
    expect(
      stalled,
      'a registry key must not masquerade as the peer group address',
    ).not.toHaveBeenCalled()
    address = 'ready-group-address'
    await f.lane.restore([])
    expect(stalled).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ groupID: address }))
  },
)

test('r1 local completion starts finishing for a walk-blocked record with no task', async () => {
  const f = fixture()
  const record = await f.stage(await f.make(1))
  f.rows.delete(record.frame.id)
  f.lane.completionCoverage.committed([record.frame.id], [])
  await vi.waitFor(() =>
    expect(f.lane.deliveryOwner.status(record.frame.id)?.lifecycle.kind).toBe('settled'),
  )
  expect(f.lane.pendingRecords()).toEqual([])
})
