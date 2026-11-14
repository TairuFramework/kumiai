import { encodeEventFrame } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane, frameID } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { createDeliveryWalk } from '../src/delivery-walk.js'
import type { Obligation } from '../src/drain-obligations.js'
import { createDrainReservation } from '../src/drain-reservation.js'
import { runDrainAttempt } from '../src/drain-traversal.js'
import { APP_DRAIN_FRAME_BYTES, APP_DRAIN_SOFT_BUDGET_BYTES } from '../src/intake-budget.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat } from './fixtures/peer.js'

const position = (n: number) => String(n).padStart(12, '0')
afterEach(() => vi.useRealTimers())

function fixture(
  options: {
    segments?: boolean
    claim?: (record: PendingAppFrame, invoke: () => Promise<void>) => Promise<boolean>
    handler?: () => Promise<void>
  } = {},
) {
  vi.useFakeTimers()
  const key = { groupID: 'delivery-walk', incarnation: 1 }
  const older = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
  const anchor = options.segments
    ? { epoch: 2, secret: fakeEpochSecret(2, APP_TOPIC_LABEL) }
    : older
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
      anchor: () => anchor,
      departing: () => (options.segments ? [{ anchor: older, departedAt: 2 }] : []),
      appliedEpoch: () => reader.epoch(),
      groupID: () => key.groupID,
      scheduleDelivery: (start) => starts.push(start),
      // Tests drive each pull explicitly, including continuations.
      scheduleDrain: async () => {},
      ...(options.claim === undefined ? {} : { claimOpened: options.claim }),
      deliver: async (record) => {
        seen.push(record.frame.position)
        await options.handler?.()
      },
    }),
    deliveryWalk: walk,
  }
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
    walk,
    reader,
    rows,
    seen,
    topic,
    cursor,
    make,
    stage,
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
    f.lane.stopOpening()
    await f.workers()
    expect(f.seen).toEqual([position(10)])
  } finally {
    release.resolve(null)
    await pulling
    await f.lane.idle()
  }
})
