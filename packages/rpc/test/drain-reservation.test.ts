import { encodeEventFrame } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult, HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane, frameID } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { createDrainReservation, type DrainFetchTicket } from '../src/drain-reservation.js'
import { AppFetchBusyError, createHubMux, type HubMux } from '../src/hub-mux.js'
import { createRetainedIngress, type RetainedIngress } from '../src/retained-ingress.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { chat } from './fixtures/peer.js'

const FRAME = 786_432
const SOFT = 16 * 1024 * 1024
const cleanups: Array<() => unknown> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((fn) => fn()))
})
function message(index: number, size = FRAME): StoredMessage {
  return {
    topicID: 'topic:app',
    sequenceID: String(index).padStart(12, '0'),
    logPosition: String(index).padStart(12, '0'),
    senderDID: 'alice',
    payload: new Uint8Array(size),
  }
}
function page(messages: Array<StoredMessage>): HubFetchTopicResult {
  return {
    messages,
    head: messages.at(-1)?.sequenceID ?? null,
    oldest: messages[0]?.sequenceID ?? null,
    gap: false,
  }
}
function reservation(holder = createRetainedIngress(), softBudget = SOFT) {
  return createDrainReservation({ softBudget, frameBytes: FRAME, budget: holder.budget })
}
function inventory(bytes: number) {
  return [
    {
      topicID: 'topic:inventory',
      logPosition: '000000000001',
      bytes: new Uint8Array(bytes),
      settled: defer<void>().promise,
    },
  ]
}
function fixture(fetchTopic: LogHub['fetchTopic'], holder = createRetainedIngress()) {
  const base = new FakeHub()
  const queued: Array<StoredMessage> = []
  let pending: ((value: IteratorResult<StoredMessage>) => void) | undefined
  let reads = 0
  const subscription: HubReceiveSubscription = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        reads += 1
        const value = queued.shift()
        return value == null
          ? new Promise((resolve) => {
              pending = resolve
            })
          : Promise.resolve({ done: false, value })
      },
      return: async () => ({ done: true, value: undefined }),
    }),
    return() {},
  }
  const mux = createHubMux({
    hub: {
      publish: base.publish.bind(base),
      subscribe: base.subscribe.bind(base),
      unsubscribe: base.unsubscribe.bind(base),
      receive: () => subscription,
      fetchTopic,
    },
    retainedIngress: holder,
    sourceWire: createMemorySourceWire(),
    localDID: 'bob',
    onReceiveEnded: () => {},
  })
  cleanups.push(() => mux.dispose())
  return {
    mux,
    holder,
    reads: () => reads,
    push: (value: StoredMessage) => {
      if (pending == null) queued.push(value)
      else {
        const resolve = pending
        pending = undefined
        resolve({ done: false, value })
      }
    },
    fetch: (limit = 100, signal = new AbortController().signal, drainTicket?: DrainFetchTicket) =>
      mux.fetchTopic({ drainTicket, topicID: 'topic:app', limit, signal }),
  }
}
function outstanding(mux: HubMux): Array<{ limit: number; settled: Promise<void> }> {
  return mux.outstandingAppRequests()
}

function retain(mux: HubMux, holder: RetainedIngress): void {
  mux.observeIngress((value, via) =>
    holder.add({
      topicID: value.topicID,
      logPosition: via === 'fetch' ? value.sequenceID : (value.logPosition as string),
      bytes: value.payload,
    }),
  )
}

test('initial inventory consumes budget', () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  drain.open([], inventory(16 * FRAME))
  expect(drain.active()).toBe(true)
  expect(holder.budget.bytes()).toBe(12_582_912)
  expect(drain.reserve()?.limit).toBe(5)
  drain.close()
  expect(drain.active()).toBe(false)
})

test.each([
  [0, 21],
  [SOFT - 1, 1],
  [SOFT - FRAME, 1],
  [SOFT - 2 * FRAME, 2],
  [SOFT - 3 * FRAME + 1, 2],
])('limit = clamp(floor(remaining / 786_432), 1, 100): inventory %i gives %i', (bytes, limit) => {
  const drain = reservation()
  drain.open([], inventory(bytes))
  expect(drain.reserve()?.limit).toBe(limit)
})

test('limit clamps at 100 with more than 100 frames of capacity', () => {
  const drain = reservation(createRetainedIngress(), 200 * FRAME)
  drain.open([], [])
  expect(drain.reserve()?.limit).toBe(100)
})

test('exhausted budget returns null and starts no fetch', async () => {
  let starts = 0
  const f = fixture(async () => {
    starts += 1
    return page([])
  })
  const drain = reservation(f.holder)
  drain.open([], inventory(SOFT))
  expect(drain.reserve()).toBeNull()
  await expect(f.fetch()).rejects.toBeInstanceOf(AppFetchBusyError)
  expect(starts).toBe(0)
})

test('failed-observation bytes are charged before the request reservation is released', async () => {
  const response = defer<HubFetchTopicResult>()
  const f = fixture(() => response.promise)
  const drain = reservation(f.holder)
  drain.open([], [])
  const snapshots: Array<number> = []
  f.holder.subscribe(() => snapshots.push(f.holder.budget.bytes()))
  f.mux.observeIngress(() => {
    throw new Error('observer failed')
  })
  const request = f.fetch(1)
  expect(f.holder.budget.bytes()).toBe(FRAME)
  response.resolve(page([message(1)]))
  await request
  expect(snapshots).toEqual([2 * FRAME])
  expect(f.holder.budget.bytes()).toBe(FRAME)
  f.holder.release('topic:app', '000000000001')
  expect(f.holder.budget.bytes()).toBe(0)
})

test('a full holder pauses fetch intake and parks the push reader, and a release resumes both', async () => {
  let starts = 0
  const f = fixture(async () => {
    starts += 1
    return page([])
  })
  const drain = reservation(f.holder)
  drain.open([], [])
  const delivered: Array<StoredMessage> = []
  f.mux.onInbound('topic:app', (value) => delivered.push(value))
  const health = f.mux.observationHealth()
  f.holder.add({ topicID: 'topic:held', logPosition: '000000000001', bytes: new Uint8Array(SOFT) })
  f.push(message(1, 1))
  await vi.waitFor(() => expect(f.mux.observing()).toBe(false))
  expect(f.mux.observationHealth()).toBeGreaterThan(health)
  expect(delivered).toEqual([])
  const reads = f.reads()
  await expect(f.fetch()).rejects.toBeInstanceOf(AppFetchBusyError)
  expect(starts).toBe(0)
  expect(f.reads()).toBe(reads)
  const available = defer<void>()
  f.mux.onAppFetchAvailable(() => available.resolve())
  f.holder.release('topic:held', '000000000001')
  await available.promise
  await vi.waitFor(() => expect(delivered).toEqual([message(1, 1)]))
  expect(f.mux.observing()).toBe(true)
  expect(f.reads()).toBeGreaterThan(reads)
  await f.fetch()
  expect(starts).toBe(1)
})

test('a 100-frame fulfilment of a request started before the obligation is reserved', async () => {
  const response = defer<HubFetchTopicResult>()
  const f = fixture(() => response.promise)
  retain(f.mux, f.holder)
  const request = f.fetch()
  const inherited = outstanding(f.mux)
  const drain = reservation(f.holder)
  drain.open(inherited, [])
  expect(inherited.map(({ limit }) => limit)).toEqual([100])
  expect(f.holder.budget.bytes()).toBe(100 * 786_432)
  response.resolve(page(Array.from({ length: 100 }, (_, index) => message(index + 1))))
  await request
  await inherited[0]?.settled
  expect(f.holder.entries()).toHaveLength(100)
  expect(f.holder.budget.bytes()).toBe(100 * 786_432)
  expect(outstanding(f.mux)).toEqual([])
})

test.each(['cancel', 'dispose'] as const)(
  'cancelled request stays reserved until settled: %s',
  async (end) => {
    const response = defer<HubFetchTopicResult>()
    const f = fixture(() => response.promise)
    const drain = reservation(f.holder)
    drain.open([], [])
    const controller = new AbortController()
    const request = f.fetch(2, controller.signal)
    const inherited = outstanding(f.mux)
    controller.abort(new Error('cancelled'))
    await expect(request).rejects.toThrow('cancelled')
    if (end === 'dispose') await f.mux.dispose()
    expect(outstanding(f.mux)).toHaveLength(1)
    expect(f.holder.budget.bytes()).toBe(2 * FRAME)
    response.resolve(page([]))
    await inherited[0]?.settled
    expect(f.holder.budget.bytes()).toBe(0)
    expect(outstanding(f.mux)).toEqual([])
  },
)

test('request debt outlives mux disposal and is released only when the underlying fetch settles', async () => {
  const response = defer<HubFetchTopicResult>()
  const f = fixture(() => response.promise)
  const drain = reservation(f.holder)
  drain.open([], [])
  const controller = new AbortController()
  const request = f.fetch(22, controller.signal)
  const [pending] = outstanding(f.mux)
  controller.abort(new Error('cancelled'))
  await expect(request).rejects.toThrow('cancelled')
  drain.close()
  await f.mux.dispose()
  const replacement = fixture(async () => page([]), f.holder)
  const replacementDrain = reservation(f.holder)
  replacementDrain.open([], [])
  expect(f.holder.budget.bytes()).toBe(21 * FRAME)
  // Another minimum-frame reservation can use the fractional remaining capacity.
  const last = replacementDrain.reserve()
  expect(last?.limit).toBe(1)
  await expect(replacement.fetch()).rejects.toBeInstanceOf(AppFetchBusyError)
  response.reject(new Error('wire failed'))
  await pending?.settled
  expect(f.holder.budget.bytes()).toBe(FRAME)
  last?.release(0)
  await expect(replacement.fetch()).resolves.toEqual(page([]))
})

test('hub ignoring limit keeps all relevant bytes', async () => {
  const messages = Array.from({ length: 60 }, (_, index) => message(index + 1))
  const f = fixture(async () => page(messages))
  const drain = reservation(f.holder)
  drain.open([], [])
  retain(f.mux, f.holder)
  expect((await f.fetch(1)).messages).toHaveLength(1)
  expect(f.holder.entries()).toHaveLength(60)
  for (const [index, entry] of f.holder.entries().entries()) {
    expect(entry.bytes).toBe(messages[index]?.payload)
  }
  expect(f.holder.budget.bytes()).toBe(60 * FRAME)
  await expect(f.fetch()).rejects.toBeInstanceOf(AppFetchBusyError)
})

test('staging releases retained bytes so a 40 MiB backlog completes', async () => {
  const aad = encodeAppAAD({ topicID: 'topic:app', intent: 'log' })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const event = (text: string) => encodeEventFrame({ prc: 'chat/posted', data: { text } })
  const overhead = (await sender.wrap({ bytes: event(''), aad })).byteLength
  const plaintext = event('x'.repeat(FRAME - overhead))
  const messages: Array<StoredMessage> = []
  for (let index = 1; index <= 60; index += 1) {
    const payload = await sender.wrap({ bytes: plaintext, aad })
    expect(payload.byteLength).toBe(786_432)
    messages.push({ ...message(index, 0), payload })
  }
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
  const staged: Array<string> = []
  const claimed = new Set<string>()
  const held = createRetainedIngress()
  let peak = 0
  let next = 0
  const starts: Array<number> = []
  const f = fixture(async ({ limit }) => {
    starts.push(held.budget.bytes() - (limit ?? 100) * FRAME)
    const selected = messages.slice(next, next + (limit ?? 100))
    next += selected.length
    await Promise.resolve()
    return page(selected)
  }, held)
  const drain = reservation(held)
  drain.open([], [])
  held.budget.subscribe(() => {
    peak = Math.max(peak, held.budget.bytes())
  })
  retain(f.mux, held)
  const stage = async () => {
    while (staged.length < 60) {
      try {
        await f.fetch()
      } catch (error) {
        if (!(error instanceof AppFetchBusyError)) throw error
      }
      // A committed staging write is the only event that releases these occurrences.
      for (const entry of held.entries()) {
        if (claimed.has(entry.logPosition)) continue
        claimed.add(entry.logPosition)
        await reader.unwrap({
          bytes: entry.bytes,
          expectedAAD: aad,
          frame: {
            groupID: 'group',
            incarnation: 1,
            protocol: 'chat',
            topicID: entry.topicID,
            segment: 1,
            position: entry.logPosition,
            id: frameID(entry.topicID, entry.bytes),
          },
        })
        staged.push(entry.logPosition)
        held.release(entry.topicID, entry.logPosition)
      }
    }
  }
  await Promise.all([stage(), stage()])
  expect((await reader.pending.list()).map((record) => record.frame.position).sort()).toEqual(
    messages.map((value) => value.sequenceID),
  )
  expect(rows.size).toBe(60)
  expect(new Set(staged).size).toBe(60)
  expect(staged).toHaveLength(60)
  expect(held.bytes()).toBe(0)
  expect(starts.every((bytes) => bytes < SOFT)).toBe(true)
  expect(peak).toBeLessThanOrEqual(16 * 1024 * 1024 + 4 * 786_432)
})

test('observed bytes are charged only through holder entries until they settle', () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  drain.open([], [])
  const request = drain.reserve()
  expect(request?.limit).toBe(21)
  for (let index = 1; index <= 3; index += 1) {
    const value = message(index)
    holder.add({ topicID: value.topicID, logPosition: value.sequenceID, bytes: value.payload })
  }
  request?.release(3 * FRAME)
  expect(holder.budget.bytes()).toBe(3 * FRAME)
  request?.release(3 * FRAME)
  expect(holder.budget.bytes()).toBe(3 * FRAME)
  for (const entry of holder.entries()) holder.release(entry.topicID, entry.logPosition)
  expect(holder.budget.bytes()).toBe(0)
})

test('closing releases unbacked 16 MiB inventory so a fresh open can reserve', () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  drain.open([], inventory(SOFT))
  expect(holder.budget.available()).toBe(false)
  drain.close()
  expect(holder.budget.bytes()).toBe(0)
  expect(holder.budget.available()).toBe(true)
  const fresh = reservation(holder)
  fresh.open([], [])
  expect(fresh.reserve()).not.toBeNull()
})

test('eight inventory frames plus eight distinct retained frames count as sixteen', async () => {
  const holder = createRetainedIngress()
  const entries = Array.from({ length: 8 }, (_, index) => ({
    topicID: 'topic:app',
    logPosition: String(index),
    bytes: new Uint8Array(FRAME),
  }))
  for (const entry of entries) holder.add(entry)
  const settled = defer<void>()
  const inventory = entries.map((entry) => ({
    ...entry,
    logPosition: `other:${entry.logPosition}`,
    settled: settled.promise,
  }))
  const drain = reservation(holder)
  drain.open([], inventory)
  expect(holder.budget.bytes()).toBe(16 * FRAME)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(8 * FRAME)
  for (const entry of entries) holder.release(entry.topicID, entry.logPosition)
  expect(holder.budget.bytes()).toBe(0)
})

test('an inventory occurrence backed by a holder entry counts once', async () => {
  const holder = createRetainedIngress()
  holder.add({ topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array(FRAME) })
  const settled = defer<void>()
  const drain = reservation(holder)
  drain.open(
    [],
    holder.entries().map((entry) => ({ ...entry, settled: settled.promise })),
  )
  expect(holder.budget.bytes()).toBe(FRAME)
  holder.release('topic:app', 'one')
  expect(holder.budget.bytes()).toBe(FRAME)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(0)
})

test('inventory charges distinct positions even when two entries share the same bytes', async () => {
  const holder = createRetainedIngress()
  const settled = defer<void>()
  const entry = {
    topicID: 'topic:app',
    logPosition: 'one',
    bytes: new Uint8Array(FRAME),
    settled: settled.promise,
  }
  const drain = reservation(holder)
  drain.open([], [entry, { ...entry, logPosition: 'two' }])
  expect(holder.budget.bytes()).toBe(2 * FRAME)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(0)
})

test('close releases remaining unbacked occurrences and late settlement is idempotent', async () => {
  const holder = createRetainedIngress()
  const settled = defer<void>()
  const drain = reservation(holder)
  drain.open(
    [],
    [
      {
        topicID: 'topic:app',
        logPosition: 'one',
        bytes: new Uint8Array(SOFT),
        settled: settled.promise,
      },
    ],
  )
  drain.close()
  expect(holder.budget.bytes()).toBe(0)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(0)
})

test('inherited request without settled releases its debt at close', () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  drain.open([{ limit: 21 }], [])
  expect(holder.budget.bytes()).toBe(21 * FRAME)
  drain.close()
  expect(holder.budget.bytes()).toBe(0)
})

test.each(['before open', 'after close'] as const)('reserve %s throws a state error', (state) => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  if (state === 'after close') {
    drain.open([], [])
    drain.close()
  }
  expect(() => drain.reserve()).toThrow('Drain reservation is not active')
  expect(holder.budget.bytes()).toBe(0)
})

test('a displaced reservation cannot reserve or close its successor', () => {
  const holder = createRetainedIngress()
  const first = reservation(holder)
  first.open([], [])
  const second = reservation(holder)
  second.open([], [])
  expect(() => first.reserve()).toThrow('Drain reservation is not active')
  first.close()
  expect(second.active()).toBe(true)
  expect(second.reserve()).not.toBeNull()
})

test('outstanding app requests expose frozen snapshots without ticket methods', async () => {
  const response = defer<HubFetchTopicResult>()
  const f = fixture(() => response.promise)
  const request = f.fetch(2)
  const [snapshot] = outstanding(f.mux)
  expect(Object.keys(snapshot ?? {}).sort()).toEqual(['limit', 'settled'])
  expect(Object.isFrozen(snapshot)).toBe(true)
  expect(outstanding(f.mux)[0]).not.toBe(snapshot)
  const drain = reservation(f.holder)
  drain.open(outstanding(f.mux), [])
  expect(f.holder.budget.bytes()).toBe(2 * FRAME)
  response.resolve(page([]))
  await request
  await snapshot?.settled
  expect(f.holder.budget.bytes()).toBe(0)
})

test('app delivery continues after a page fills its reduced intake limit', async () => {
  const anchor = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
  const topicID = protocolTopic({ ...anchor, protocol: 'chat' })
  const messages = [message(1, 1), message(2, 1)].map((value) => ({
    ...value,
    topicID,
    senderDID: 'bob',
  }))
  const cursors: Array<string | undefined> = []
  const f = fixture(async ({ after, limit }) => {
    cursors.push(after)
    return page(
      messages.filter((value) => after == null || value.sequenceID > after).slice(0, limit),
    )
  })
  const drain = reservation(f.holder)
  drain.open([], inventory(SOFT - 1))
  const lane = createAppLane(
    testAppLaneParams({
      mux: f.mux,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => 'group',
      groupKey: { groupID: 'group', incarnation: 1 },
      appliedEpoch: () => 1,
    }),
  )
  cleanups.push(() => lane.dispose())
  await lane.deliver()
  expect(cursors).toEqual([undefined, '000000000001', '000000000002'])
})

test('settling inventory resumes intake before the obligation closes', async () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  const settled = defer<void>()
  drain.open(
    [],
    inventory(SOFT).map((entry) => ({ ...entry, settled: settled.promise })),
  )
  expect(holder.budget.available()).toBe(false)
  settled.resolve()
  await settled.promise
  expect(drain.active()).toBe(true)
  expect(holder.budget.bytes()).toBe(0)
  expect(drain.reserve()).not.toBeNull()
})

test('a holder entry added after open shares the inventory occurrence charge', async () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  const settled = defer<void>()
  const entry = { topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array(FRAME) }
  drain.open([], [{ ...entry, settled: settled.promise }])
  holder.add({ ...entry, bytes: entry.bytes.slice() })
  expect(holder.budget.bytes()).toBe(FRAME)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(FRAME)
  holder.release(entry.topicID, entry.logPosition)
  expect(holder.budget.bytes()).toBe(0)
})

test('inventory shares a pre-existing holder charge by topic and position', async () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  const settled = defer<void>()
  const entry = { topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array(FRAME) }
  holder.add(entry)
  drain.open([], [{ ...entry, bytes: entry.bytes.slice(), settled: settled.promise }])
  expect(holder.budget.bytes()).toBe(FRAME)
  drain.close()
  expect(holder.budget.bytes()).toBe(FRAME)
  holder.release(entry.topicID, entry.logPosition)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(0)
})

test('holder release restores the charge of an unstaged inventory occurrence', async () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  const settled = defer<void>()
  const entry = { topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array(FRAME) }
  drain.open([], [{ ...entry, settled: settled.promise }])
  holder.add(entry)
  expect(holder.budget.bytes()).toBe(786_432)
  holder.release(entry.topicID, entry.logPosition)
  expect(holder.budget.bytes()).toBe(786_432)
  settled.resolve()
  await settled.promise
  expect(holder.budget.bytes()).toBe(0)
})

test('two obligations sharing a position charge once until the last settles', async () => {
  const holder = createRetainedIngress()
  const drain = reservation(holder)
  const first = defer<void>()
  const second = defer<void>()
  const entry = { topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array(FRAME) }
  drain.open(
    [],
    [
      { ...entry, settled: first.promise },
      { ...entry, bytes: entry.bytes.slice(), settled: second.promise },
    ],
  )
  expect(holder.budget.bytes()).toBe(786_432)
  first.resolve()
  await first.promise
  expect(holder.budget.bytes()).toBe(786_432)
  second.resolve()
  await second.promise
  expect(holder.budget.bytes()).toBe(0)
})

test.each(['before open', 'after open'] as const)(
  'distinct frame identities at one position sum their charges: holder added %s',
  async (when) => {
    const holder = createRetainedIngress()
    const drain = reservation(holder)
    const first = defer<void>()
    const second = defer<void>()
    const entry = { topicID: 'topic:app', logPosition: 'one', bytes: new Uint8Array([1]) }
    if (when === 'before open') holder.add(entry)
    drain.open(
      [],
      [
        { ...entry, bytes: entry.bytes.slice(), settled: first.promise },
        { ...entry, bytes: new Uint8Array([2]), settled: second.promise },
      ],
    )
    if (when === 'after open') holder.add(entry)
    expect(holder.budget.bytes()).toBe(2)
    first.resolve()
    await first.promise
    expect(holder.budget.bytes()).toBe(2)
    holder.release(entry.topicID, entry.logPosition)
    expect(holder.budget.bytes()).toBe(1)
    second.resolve()
    await second.promise
    expect(holder.budget.bytes()).toBe(0)
  },
)

test('a consumed traversal ticket cannot reserve a second fetch', async () => {
  const f = fixture(async () => page([]))
  const drain = reservation(f.holder)
  drain.open([], [])
  const controller = new AbortController()
  const ticket = drain.reserve()
  expect(ticket).not.toBeNull()
  await f.fetch(100, controller.signal, ticket ?? undefined)
  await expect(f.fetch(100, controller.signal, ticket ?? undefined)).rejects.toBeInstanceOf(
    AppFetchBusyError,
  )
  expect(outstanding(f.mux)).toEqual([])
  expect(f.holder.budget.bytes()).toBe(0)
})
