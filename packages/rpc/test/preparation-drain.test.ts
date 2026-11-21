import { encodeEventFrame } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { defer } from '@sozai/async'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import type { Anchor } from '../src/anchor.js'
import { encodeAppAAD } from '../src/app-aad.js'
import * as appLane from '../src/app-lane.js'
import {
  type AppDeliveryResumed,
  type AppDeliveryStalled,
  createAppLane,
  frameID,
} from '../src/app-lane.js'
import type { SafetyHold } from '../src/control/safety.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { createDeliveryWalk } from '../src/delivery-walk.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat } from './fixtures/peer.js'

const position = (n: number) => String(n).padStart(12, '0')
afterEach(() => vi.useRealTimers())

function fixture(
  options: {
    protocols?: Record<string, typeof chat>
    onAnchorRead?: () => void
    safetyHold?: () => SafetyHold
    segments?: boolean
    claim?: (record: PendingAppFrame, invoke: () => Promise<void>) => Promise<boolean>
    openedFailureSignal?: AbortSignal
    complete?: () => Promise<void>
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
        await options.complete?.()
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
      protocols: options.protocols ?? { chat },
      retentionSeconds: 60,
      appCursorStore: cursor,
      anchor: () => {
        options.onAnchorRead?.()
        return anchor
      },
      departing: () => departing,
      appliedEpoch: () => reader.epoch(),
      openedFailureSignal: options.openedFailureSignal,
      safetyHold: options.safetyHold,
      groupID: () => key.groupID,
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
  }
}

async function prepare(f: ReturnType<typeof fixture>) {
  expect(f.lane).toHaveProperty('prepareOpenedDrain', expect.any(Function))
  return (
    f.lane as typeof f.lane & {
      prepareOpenedDrain(): Promise<{ remaining: number }>
    }
  ).prepareOpenedDrain()
}

test('preparation drain delivers opened and staged records and leaves opening enabled', async () => {
  const f = fixture()
  const first = await f.make(10)
  const second = await f.make(20)
  await f.stage(first)
  f.messages.set(f.topic(1), [first, second])
  await f.lane.deliver()
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen).toEqual([position(10), position(20)])
  const next = await f.make(30)
  f.observe(next)
  f.lane.note('chat', next.topicID, next, null)
  f.messages.set(f.topic(1), [first, second, next])
  await f.lane.deliver()
  expect(f.lane.pendingRecords().map((record) => record.frame.position)).toEqual([position(30)])
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen).toEqual([position(10), position(20), position(30)])
})

test('repeats until no new staged records', async () => {
  let calls = 0
  const f = fixture({
    handler: async () => {
      if (++calls === 1) {
        const later = await f.make(20)
        await f.stage(later)
        f.walk.fetched(f.topic(1), position(20))
        f.walk.traversed(f.topic(1), position(20))
      }
    },
  })
  const first = await f.make(10)
  await f.stage(first)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen).toEqual([position(10), position(20)])
  expect(f.rows.size).toBe(0)
})

test('awaits in-flight delivery and completion before resolving', async () => {
  const handler = defer<void>()
  const completion = defer<void>()
  const completing = defer<void>()
  onTestFinished(() => {
    handler.resolve()
    completion.resolve()
  })
  const f = fixture({
    handler: () => handler.promise,
    complete: async () => {
      completing.resolve()
      await completion.promise
    },
  })
  const first = await f.make(10)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await f.workers()
  expect(f.seen).toEqual([position(10)])
  expect(f.lane).toHaveProperty('prepareOpenedDrain', expect.any(Function))
  let settled = false
  const preparing = prepare(f).then((result) => {
    settled = true
    return result
  })
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toBe(false)
  handler.resolve()
  await completing.promise
  await vi.advanceTimersByTimeAsync(0)
  expect(settled).toBe(false)
  expect(f.rows.size).toBe(1)
  completion.resolve()
  expect(await preparing).toEqual({ remaining: 0 })
  expect(f.rows.size).toBe(0)
  expect(f.seen).toEqual([position(10)])
})

test('ineligible records are counted in remaining, not delivered', async () => {
  const f = fixture()
  await f.stage(await f.make(10))
  expect(await prepare(f)).toEqual({ remaining: 1 })
  expect(f.seen).toEqual([])
  expect(f.rows.size).toBe(1)
})

test('obeys delivery-walk eligibility after claim wait', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  const f = fixture({
    claim: async (_record, invoke) => {
      entered.resolve()
      await release.promise
      await invoke()
      return true
    },
  })
  const first = await f.make(10)
  await f.stage(first)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  expect(f.lane).toHaveProperty('prepareOpenedDrain', expect.any(Function))
  const preparing = prepare(f)
  await entered.promise
  f.observe(await f.make(5))
  release.resolve()
  expect(await preparing).toEqual({ remaining: 1 })
  expect(f.seen).toEqual([])
})

test('late older-segment arrival withholds the later segment', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  const f = fixture({
    segments: true,
    claim: async (_record, invoke) => {
      entered.resolve()
      await release.promise
      await invoke()
      return true
    },
  })
  const later = await f.make(5, 2)
  await f.stage(later, 2)
  f.messages.set(f.topic(2), [later])
  await f.lane.deliver()
  expect(f.lane).toHaveProperty('prepareOpenedDrain', expect.any(Function))
  const preparing = prepare(f)
  await entered.promise
  f.observe(await f.make(30))
  release.resolve()
  expect(await preparing).toEqual({ remaining: 1 })
  expect(f.seen).toEqual([])
})

test('staged-only segment records are prepared in segment-first order', async () => {
  const f = fixture({ segments: true })
  await f.stage(await f.make(20))
  await f.stage(await f.make(5, 2), 2)
  f.setAnchor({ epoch: 34, secret: fakeEpochSecret(34, APP_TOPIC_LABEL) })
  f.reader.setEpoch(34)
  f.lane.reset()
  await f.lane.deliver()
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen).toEqual([position(20), position(5)])
  expect(f.rows.size).toBe(0)
})

test('a second call starts fresh', async () => {
  const f = fixture()
  expect(await prepare(f)).toEqual({ remaining: 0 })
  const first = await f.make(10)
  await f.stage(first)
  expect(await prepare(f)).toEqual({ remaining: 1 })
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen).toEqual([position(10)])
})

test('preparation stops after eight passes under continuous staging and leaves opening enabled', async () => {
  let calls = 0
  let producing = true
  const f = fixture({
    handler: async () => {
      calls++
      if (producing) {
        const next = await f.make(calls + 1)
        await f.stage(next)
        f.walk.fetched(f.topic(1), position(calls + 1))
        f.walk.traversed(f.topic(1), position(calls + 1))
        // Fail promptly if the pass cap is removed, without starving the runner's timeout.
        if (calls > 8) throw new Error('Preparation exceeded eight passes')
      }
    },
  })
  const first = await f.make(1)
  await f.stage(first)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await expect(prepare(f)).resolves.toEqual({ remaining: 1 })
  expect(appLane).toHaveProperty('APP_PREPARATION_MAX_PASSES', 8)
  expect(calls).toBe(8)
  expect(f.lane.pendingRecords().map((record) => record.frame.position)).toEqual([position(9)])
  expect(f.rows.size).toBe(1)
  producing = false
  const pushed = await f.make(10)
  f.observe(pushed)
  f.lane.note('chat', pushed.topicID, pushed, null)
  f.messages.set(f.topic(1), [pushed])
  await f.lane.deliver()
  expect(f.lane.pendingRecords().map((record) => record.frame.position)).toContain(position(10))
  expect(await prepare(f)).toEqual({ remaining: 0 })
  expect(f.seen.slice(-2)).toEqual([position(9), position(10)])
})

test('fatal preparation handler failure is latched without re-invoking the handler', async () => {
  const failure = new AbortController()
  const fatal = new Error('Fatal opened delivery failure')
  const handler = vi.fn(async () => {
    failure.abort(fatal)
    throw fatal
  })
  const f = fixture({ openedFailureSignal: failure.signal, handler })
  const first = await f.make(10)
  await f.stage(first)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await expect(prepare(f)).resolves.toEqual({ remaining: 1 })
  await expect(prepare(f)).resolves.toEqual({ remaining: 1 })
  f.lane.retryDelivery()
  await f.workers()
  expect(handler).toHaveBeenCalledTimes(1)
  expect(f.rows.size).toBe(1)
  await expect(f.lane.idle()).rejects.toBe(fatal)
})

test('transient preparation failure schedules the worker backoff after a competing worker exits', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  let calls = 0
  const f = fixture({
    handler: async () => {
      if (++calls === 2) {
        entered.resolve()
        await release.promise
        throw new Error('Try again')
      }
    },
  })
  const first = await f.make(10)
  const second = await f.make(20)
  await f.stage(first)
  await f.stage(second)
  f.messages.set(f.topic(1), [first, second])
  await f.lane.deliver()
  const preparing = prepare(f)
  await entered.promise
  // This worker observes preparation's occupied protocol and exits.
  await f.workers()
  release.resolve()
  await expect(preparing).resolves.toEqual({ remaining: 1 })
  expect(calls).toBe(2)
  expect(f.rows.size).toBe(1)
  const failedAt = Date.now()
  await vi.runOnlyPendingTimersAsync()
  expect(Date.now() - failedAt).toBe(1000)
  expect(calls).toBe(3)
  expect(f.rows.size).toBe(0)
})

test('preparation joins a transiently failing in-flight worker with allSettled', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  onTestFinished(() => release.resolve())
  let calls = 0
  const f = fixture({
    handler: async () => {
      if (++calls === 1) {
        entered.resolve()
        await release.promise
        throw new Error('Try again')
      }
    },
  })
  const first = await f.make(10)
  f.messages.set(f.topic(1), [first])
  await f.lane.deliver()
  await f.workers()
  await entered.promise
  const preparing = prepare(f)
  release.resolve()
  await expect(preparing).resolves.toEqual({ remaining: 1 })
  expect(calls).toBe(1)
  await vi.runOnlyPendingTimersAsync()
  expect(calls).toBe(2)
  expect(f.rows.size).toBe(0)
})

test('preparation does not join an unrelated claim for an ineligible selection', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  const f = fixture({
    claim: async (_record, work) => {
      entered.resolve()
      await release.promise
      await work()
      return true
    },
  })
  await f.stage(await f.make(10))
  f.lane.deliveryExecutor.request('chat', () => [])
  await entered.promise
  let prepared = false
  const preparing = prepare(f).then((result) => {
    prepared = true
    return result
  })
  try {
    await vi.waitFor(() =>
      expect(prepared, 'unadmitted discovery must not park reversible preparation').toBe(true),
    )
    expect(await preparing).toEqual({ remaining: 1 })
    expect(f.seen).toEqual([])
    expect(f.rows.size).toBe(1)
  } finally {
    release.resolve()
    await preparing
  }
})

test('r1 preparation skips a failed protocol while a healthy protocol prepares', async () => {
  const f = fixture({ protocols: { chat, other: chat } })
  const bad = await f.stage(await f.make(1))
  const good = {
    ...bad,
    frame: {
      ...bad.frame,
      id: 'healthy',
      protocol: 'other',
      topicID: 'other',
      position: position(2),
    },
  }
  await f.restore(good)
  const token = f.lane.deliveryOwner.beginDispatch(bad.frame.id, () => true)
  if (!token) throw new Error('Missing failure attempt')
  f.lane.deliveryOwner.attemptFailed(token, new Error('failed chat'), Date.now() + 100000)
  f.lane.stopOpening({ committed: true })
  expect(await f.lane.prepareOpenedDrain()).toEqual({ remaining: 1 })
  expect(f.seen).toEqual([position(2)])
  expect(f.lane.deliveryOwner.status(bad.frame.id)?.lifecycle).toMatchObject({
    failure: { error: new Error('failed chat') },
  })
})
