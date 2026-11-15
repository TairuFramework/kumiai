import { encodeEventFrame } from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { APP_PULL_DEADLINE_MS, createAppLane, frameID } from '../src/app-lane.js'
import type { PendingAppFrame } from '../src/crypto.js'
import { createObligationSet, type Obligation, type Occurrence } from '../src/drain-obligations.js'
import { createDrainReservation, type DrainFetchTicket } from '../src/drain-reservation.js'
import { type DrainClassification, runDrainAttempt } from '../src/drain-traversal.js'
import { AppFetchBusyError, createHubMux } from '../src/hub-mux.js'
import { APP_DRAIN_FRAME_BYTES, APP_DRAIN_SOFT_BUDGET_BYTES } from '../src/intake-budget.js'
import { createRetainedIngress } from '../src/retained-ingress.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { chat } from './fixtures/peer.js'

const position = (value: number) => String(value).padStart(12, '0')
function message(value: number, topicID = 'topic:app'): StoredMessage {
  return {
    topicID,
    sequenceID: position(value),
    senderDID: 'alice',
    payload: new Uint8Array([value]),
  }
}
function page(values: Array<number>, head: number | null, gap = false): HubFetchTopicResult {
  return {
    messages: values.map((value) => message(value)),
    head: head === null ? null : position(head),
    oldest: values.length === 0 ? null : position(values[0] as number),
    gap,
  }
}
function fixture() {
  const holder = createRetainedIngress()
  const reservation = createDrainReservation({
    softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
    frameBytes: APP_DRAIN_FRAME_BYTES,
    budget: holder.budget,
  })
  reservation.open([], [])
  const obligation: Obligation = {
    key: { groupID: 'group', incarnation: 1 },
    lifecycleGeneration: 1,
    transition: 'commit:next',
    protocol: 'chat',
    segmentAnchorEpoch: 1,
    topicID: 'topic:app',
    evicted: [1],
    occurrences: new Map(),
  }
  const staged: Array<Occurrence> = []
  const calls: Array<{ after: string | null; limit: number; signal: AbortSignal }> = []
  const run = (
    params: {
      obligation?: Obligation
      reservation?: ReturnType<typeof createDrainReservation>
      pages?: Array<HubFetchTopicResult>
      fetch?: (
        after: string | null,
        limit: number,
        signal: AbortSignal,
        ticket: DrainFetchTicket,
      ) => Promise<HubFetchTopicResult>
      frontier?: string | null
      budget?: number
      stage?: (occurrence: Occurrence) => Promise<'staged' | 'settled'>
      classify?: (value: StoredMessage) => DrainClassification
    } = {},
  ) => {
    let index = 0
    return runDrainAttempt({
      obligation: params.obligation ?? obligation,
      reservation: params.reservation ?? reservation,
      frontier: params.frontier === undefined ? position(0) : params.frontier,
      deadlineMs: APP_PULL_DEADLINE_MS,
      budget: { pages: params.budget ?? 10 },
      fetch: (after, limit, signal, ticket) => {
        calls.push({ after, limit, signal })
        if (params.fetch != null) return params.fetch(after, limit, signal, ticket)
        const response = params.pages?.[index++]
        if (response == null) throw new Error('unexpected fetch')
        return Promise.resolve(response)
      },
      classify: params.classify ?? (() => 'evicted'),
      stage:
        params.stage ??
        (async (occurrence) => {
          staged.push(occurrence)
          return 'staged'
        }),
    })
  }
  const hold = (value: number) => {
    const occurrence: Occurrence = {
      topicID: 'topic:app',
      position: position(value),
      bytes: message(value).payload,
      epoch: 1,
    }
    obligation.occurrences.set(`local:${value}`, occurrence)
    return occurrence
  }
  return { holder, reservation, obligation, staged, calls, run, hold }
}

afterEach(() => vi.useRealTimers())

test('unresolved fetch reports fetch-stalled after the deadline', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const response = defer<HubFetchTopicResult>()
  let result: unknown
  const attempt = f.run({ fetch: () => response.promise }).then((value) => {
    result = value
  })
  await vi.advanceTimersByTimeAsync(9_999)
  expect(result).toBeUndefined()
  expect(f.holder.budget.bytes()).toBe(16_515_072)
  expect(f.calls[0]?.signal.aborted).toBe(false)
  await vi.advanceTimersByTimeAsync(1)
  expect(result).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-stalled' })
  await attempt
  expect(f.calls[0]?.signal.aborted).toBe(true)
  expect(f.holder.budget.bytes()).toBe(16_515_072)
  response.resolve(page([1, 2], 2))
  await vi.advanceTimersByTimeAsync(0)
  expect([...f.obligation.occurrences.values()].map((value) => value.position)).toEqual([
    '000000000001',
    '000000000002',
  ])
  expect(f.holder.budget.bytes()).toBe(2)
  expect(f.staged).toEqual([])
  expect(await f.run({ pages: [page([], 2, true)] })).toEqual({
    prefixUnknown: false,
    kind: 'settled',
    frontier: '000000000002',
  })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000001', '000000000002'])
  expect(f.holder.budget.bytes()).toBe(0)
})

test('fixed target ignores later head growth', async () => {
  const f = fixture()
  expect(await f.run({ pages: [page([1], 2), page([2, 3], 3)] })).toEqual({
    prefixUnknown: false,
    kind: 'settled',
    frontier: '000000000002',
  })
  expect(f.calls.map(({ after }) => after)).toEqual(['000000000000', '000000000001'])
  expect(f.staged.map((value) => value.position)).toEqual([
    '000000000001',
    '000000000002',
    '000000000003',
  ])
  expect(f.holder.budget.bytes()).toBe(0)
})

test('empty terminal page completes', async () => {
  const f = fixture()
  expect(await f.run({ frontier: position(3), pages: [page([], 3)] })).toEqual({
    prefixUnknown: false,
    kind: 'settled',
    frontier: '000000000003',
  })
  expect(f.calls).toHaveLength(1)
})

test('backwards head fails with fetch-failed', async () => {
  const f = fixture()
  expect(await f.run({ pages: [page([1], 3), page([2], 2)] })).toEqual({
    prefixUnknown: false,
    kind: 'failed',
    reason: 'fetch-failed',
  })
  expect(f.calls).toHaveLength(2)
  expect(f.obligation.occurrences.size + f.staged.length).toBeGreaterThanOrEqual(2)
})

test('head cannot shrink after growing beyond the fixed target', async () => {
  const f = fixture()
  expect(await f.run({ pages: [page([1], 3), page([2], 5), page([3], 4)] })).toEqual({
    prefixUnknown: false,
    kind: 'failed',
    reason: 'fetch-failed',
  })
})

test.each([[[1, 1]], [[2, 1]], [[0]]])('repeated position fails: %j', async (values) => {
  const f = fixture()
  expect(await f.run({ pages: [page(values, 2)] })).toEqual({
    prefixUnknown: false,
    kind: 'failed',
    reason: 'fetch-failed',
  })
  expect(f.calls).toHaveLength(1)
})

test('repeated position across pages fails', async () => {
  const f = fixture()
  expect(await f.run({ pages: [page([1], 2), page([1], 2)] })).toEqual({
    prefixUnknown: false,
    kind: 'failed',
    reason: 'fetch-failed',
  })
  expect(f.calls).toHaveLength(2)
})

test('budget exhaustion is continue not settled', async () => {
  const f = fixture()
  expect(await f.run({ budget: 1, pages: [page([1], 2)] })).toEqual({
    prefixUnknown: false,
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000001',
  })
  expect(f.calls).toHaveLength(1)
  expect(f.staged.map((value) => value.position)).toEqual(['000000000001'])
})

test('zero page budget starts no fetch', async () => {
  const f = fixture()
  expect(await f.run({ budget: 0 })).toEqual({
    prefixUnknown: false,
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000000',
  })
  expect(f.calls).toEqual([])
})

test('null reservation is fetch-capacity', async () => {
  const f = fixture()
  f.holder.add({
    topicID: 'topic:other',
    logPosition: position(1),
    bytes: new Uint8Array(16_777_216),
  })
  expect(await f.run()).toEqual({
    prefixUnknown: false,
    kind: 'continue',
    reason: 'fetch-capacity',
    frontier: '000000000000',
  })
  expect(f.calls).toEqual([])
})

test('gap settles missing positions only', async () => {
  const f = fixture()
  const local = f.hold(2)
  const staging = defer<'staged'>()
  let result: unknown
  const attempt = f
    .run({
      pages: [page([4], 4, true)],
      stage: async (value) => {
        f.staged.push(value)
        if (value === local) return staging.promise
        return 'staged'
      },
    })
    .then((value) => {
      result = value
    })
  await vi.waitFor(() => expect(f.staged).toContain(local))
  expect(result).toBeUndefined()
  staging.resolve('staged')
  await attempt
  expect(result).toEqual({ prefixUnknown: false, kind: 'settled', frontier: '000000000004' })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000002', '000000000004'])
})

test('held ciphertext pruned on hub is staged from local bytes', async () => {
  const f = fixture()
  const local = f.hold(1)
  expect(await f.run({ frontier: position(2), pages: [page([], 4, true)] })).toEqual({
    prefixUnknown: false,
    kind: 'settled',
    frontier: '000000000004',
  })
  expect(f.staged).toEqual([local])
  expect(f.staged[0]?.bytes).toBe(local.bytes)
})

test('no-cursor first fetch reports prefix-unknown', async () => {
  const f = fixture()
  expect(await f.run({ frontier: null, pages: [page([], null)] })).toEqual({
    prefixUnknown: true,
    kind: 'prefix-unknown',
  })
  expect(f.calls[0]?.after).toBeNull()
})

test('pruned prefix still drains suffix', async () => {
  const f = fixture()
  expect(await f.run({ frontier: null, pages: [page([4], 5), page([5], 5)] })).toEqual({
    prefixUnknown: true,
    kind: 'prefix-unknown',
  })
  expect(f.calls.map(({ after }) => after)).toEqual([null, '000000000004'])
  expect(f.staged.map((value) => value.position)).toEqual(['000000000004', '000000000005'])
})

test('delivery cursor untouched', async () => {
  const f = fixture()
  const anchor = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
  const topicID = protocolTopic({ ...anchor, protocol: 'chat' })
  f.obligation.topicID = topicID
  const aad = encodeAppAAD({ topicID, intent: 'log' })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const records = new Map<string, PendingAppFrame>()
  const reader = createFakeCrypto({
    epoch: 1,
    localDID: 'bob',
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
  const messages: Array<StoredMessage> = []
  for (const value of [1, 2])
    messages.push({
      ...message(value, topicID),
      payload: await sender.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: String(value) } }),
        aad,
      }),
    })
  const cursor = createMemoryAppCursorStore()
  await cursor.save({ topicID, position: position(0) })
  const fetched: Array<string | undefined> = []
  const base = new FakeHub()
  const mux = createHubMux({
    hub: {
      publish: base.publish.bind(base),
      subscribe: base.subscribe.bind(base),
      unsubscribe: base.unsubscribe.bind(base),
      receive: base.receive.bind(base),
      fetchTopic: async ({ after }) => {
        fetched.push(after)
        return {
          messages: messages.filter((value) => after == null || value.sequenceID > after),
          head: position(2),
          oldest: position(1),
          gap: false,
        }
      },
    },
    localDID: 'bob',
    sourceWire: createMemorySourceWire(),
    retainedIngress: f.holder,
    onReceiveEnded: () => {},
  })
  const delivered: Array<string> = []
  const lane = createAppLane(
    testAppLaneParams({
      mux,
      crypto: reader,
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => 'group',
      groupKey: f.obligation.key,
      appliedEpoch: () => 1,
      appCursorStore: cursor,
      deliver: async (record) => {
        delivered.push(record.frame.position)
      },
    }),
  )
  try {
    expect(
      await f.run({
        frontier: await cursor.load(topicID),
        fetch: (after, limit, signal, drainTicket) =>
          mux.fetchTopic({ topicID, after: after ?? undefined, limit, signal, drainTicket }),
        classify: (value) => (value.sequenceID === position(1) ? 'skip' : 'evicted'),
        stage: async (occurrence) => {
          await reader.unwrap({
            bytes: occurrence.bytes,
            expectedAAD: aad,
            frame: {
              ...f.obligation.key,
              topicID,
              protocol: 'chat',
              segment: 1,
              position: occurrence.position,
              id: frameID(topicID, occurrence.bytes),
            },
          })
          return 'staged'
        },
      }),
    ).toEqual({ prefixUnknown: false, kind: 'settled', frontier: '000000000002' })
    expect(cursor.history(topicID)).toEqual(['000000000000'])
    expect(delivered).toEqual([])
    expect([...records.values()].map((record) => record.frame.position)).toEqual(['000000000002'])
    await lane.restore([...records.values()])
    await lane.deliver()
    await lane.idle()
    expect(fetched.slice(0, 2)).toEqual(['000000000000', '000000000000'])
    await vi.waitFor(() => expect(delivered).toContain('000000000001'))
    await vi.waitFor(() => expect(records.size).toBe(0))
  } finally {
    lane.dispose()
    await mux.dispose()
  }
})

test('busy slot continues and releases its unused reservation', async () => {
  const f = fixture()
  expect(
    await f.run({
      fetch: async () => {
        throw new AppFetchBusyError('busy')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'continue', reason: 'busy', frontier: '000000000000' })
  expect(f.holder.budget.bytes()).toBe(0)
})

test('rejected fetch fails and releases its request debt', async () => {
  const f = fixture()
  expect(
    await f.run({
      fetch: async () => {
        throw new Error('offline')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-failed' })
  expect(f.holder.budget.bytes()).toBe(0)
})

test('staging failure preserves held ciphertext and reports storage-failed', async () => {
  const f = fixture()
  const local = f.hold(1)
  expect(
    await f.run({
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  expect([...f.obligation.occurrences.values()]).toContain(local)
  expect(f.calls).toEqual([])
})

test('completed frames settle, invalid frames finish processing, and future frames are skipped', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1, 2, 3], 3)],
      classify: (value) => {
        if (value.sequenceID === position(1)) return 'completed'
        return value.sequenceID === position(2) ? 'invalid' : 'skip'
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'settled', frontier: '000000000003' })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000002'])
})

test.each([
  ['head before the cursor', page([], 1)],
  ['message beyond head', page([3], 2)],
  ['oldest after head', { ...page([3], 3), oldest: position(4) }],
  ['message before oldest', { ...page([3], 3), oldest: position(4), head: position(5) }],
  ['wrong topic', { ...page([3], 3), messages: [message(3, 'topic:other')] }],
  ['empty non-terminal page', { ...page([], 4), oldest: position(3) }],
  ['invalid position', { ...page([3], 3), messages: [{ ...message(3), sequenceID: '' }] }],
  ['missing head', { messages: [], oldest: null, gap: false }],
  ['invalid messages', { messages: null, head: null, oldest: null, gap: false }],
] as const)('malformed page fails: %s', async (_name, malformed) => {
  const f = fixture()
  expect(
    await f.run({ frontier: position(2), fetch: async () => malformed as HubFetchTopicResult }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-failed' })
})

function muxFixture(fetch: () => Promise<HubFetchTopicResult>, retainIngress = true) {
  const f = fixture()
  const hub = new FakeHub()
  const mux = createHubMux({
    hub: {
      publish: hub.publish.bind(hub),
      subscribe: hub.subscribe.bind(hub),
      unsubscribe: hub.unsubscribe.bind(hub),
      receive: hub.receive.bind(hub),
      fetchTopic: fetch,
    },
    localDID: 'bob',
    sourceWire: createMemorySourceWire(),
    retainedIngress: f.holder,
    onReceiveEnded: () => {},
  })
  if (retainIngress) {
    mux.observeIngress((value) =>
      f.holder.add({
        topicID: value.topicID,
        logPosition: value.sequenceID,
        bytes: value.payload,
      }),
    )
  }
  return {
    ...f,
    mux,
    fetch: (
      after: string | null,
      limit: number,
      signal: AbortSignal,
      drainTicket: DrainFetchTicket,
    ) =>
      mux.fetchTopic({
        drainTicket,
        topicID: 'topic:app',
        ...(after === null ? {} : { after }),
        limit,
        signal,
      }),
  }
}

test('mux traversal reserves a page once and retains late bytes until staging', async () => {
  vi.useFakeTimers()
  const response = defer<HubFetchTopicResult>()
  const f = muxFixture(() => response.promise)
  try {
    let result: unknown
    const attempt = f.run({ fetch: f.fetch }).then((value) => {
      result = value
    })
    await vi.advanceTimersByTimeAsync(0)
    expect(f.holder.budget.bytes()).toBe(16_515_072)
    expect(f.mux.outstandingAppRequests()).toHaveLength(1)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(result).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-stalled' })
    await attempt
    expect(f.mux.outstandingAppRequests()).toHaveLength(1)
    expect(f.holder.budget.bytes()).toBe(16_515_072)
    response.resolve(page([1, 2], 2))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.holder.entries().map((entry) => entry.logPosition)).toEqual([
      '000000000001',
      '000000000002',
    ])
    expect(f.holder.budget.bytes()).toBe(2)
    expect(f.mux.outstandingAppRequests()).toEqual([])
  } finally {
    await f.mux.dispose()
  }
})

test('mux accepts a pre-reserved minimum frame even when that reservation fills the budget', async () => {
  const f = muxFixture(async () => page([1], 1))
  f.holder.add({
    topicID: 'topic:other',
    logPosition: position(1),
    bytes: new Uint8Array(16_777_215),
  })
  try {
    expect(await f.run({ fetch: f.fetch })).toEqual({
      prefixUnknown: false,
      kind: 'settled',
      frontier: '000000000001',
    })
    expect(f.calls[0]?.limit).toBe(1)
    expect(f.staged.map((value) => value.position)).toEqual(['000000000001'])
  } finally {
    await f.mux.dispose()
  }
})

test('received raw frames consume budget until staging commits', async () => {
  const f = fixture()
  const staging = defer<'staged'>()
  let result: unknown
  const messages = [message(1), message(2)].map((value) => ({
    ...value,
    payload: new Uint8Array(786_432),
  }))
  const attempt = f
    .run({
      pages: [{ ...page([1, 2], 2), messages }],
      stage: async (value) => {
        f.staged.push(value)
        return staging.promise
      },
    })
    .then((value) => {
      result = value
    })
  await vi.waitFor(() => expect(f.staged).toHaveLength(1))
  expect(result).toBeUndefined()
  expect(f.holder.budget.bytes()).toBe(1_572_864)
  staging.resolve('staged')
  await attempt
  expect(result).toEqual({ prefixUnknown: false, kind: 'settled', frontier: '000000000002' })
  expect(f.holder.budget.bytes()).toBe(0)
})

test('a first fetch on an entirely pruned log still reports prefix-unknown', async () => {
  const f = fixture()
  expect(await f.run({ frontier: null, pages: [page([], 4)] })).toEqual({
    prefixUnknown: true,
    kind: 'prefix-unknown',
  })
})

test('an empty gap can end after retained entries behind the cursor', async () => {
  const f = fixture()
  expect(
    await f.run({ frontier: position(2), pages: [{ ...page([], 4, true), oldest: position(1) }] }),
  ).toEqual({ prefixUnknown: false, kind: 'settled', frontier: '000000000004' })
})

test('each page gets its own deadline', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const first = defer<HubFetchTopicResult>()
  const second = defer<HubFetchTopicResult>()
  let result: unknown
  const attempt = f
    .run({ fetch: (after) => (after === position(0) ? first.promise : second.promise) })
    .then((value) => {
      result = value
    })
  await vi.advanceTimersByTimeAsync(9_000)
  first.resolve(page([1], 2))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.calls).toHaveLength(2)
  await vi.advanceTimersByTimeAsync(9_999)
  expect(result).toBeUndefined()
  await vi.advanceTimersByTimeAsync(1)
  expect(result).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-stalled' })
  await attempt
  expect(f.calls.map(({ signal }) => signal.aborted)).toEqual([false, true])
  second.reject(new Error('late failure'))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.holder.budget.bytes()).toBe(0)
})

test('an observer failure keeps the entire relevant raw response', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1, 2, 3], 3)],
      classify: (value) => {
        if (value.sequenceID === position(2)) throw new Error('epoch decoder failed')
        return 'evicted'
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-failed' })
  expect([...f.obligation.occurrences.values()].map((value) => value.position)).toEqual([
    '000000000001',
    '000000000002',
    '000000000003',
  ])
  expect(f.holder.budget.bytes()).toBe(3)
})

test('a traversal ticket never bypasses occupied app slots', async () => {
  const response = defer<HubFetchTopicResult>()
  let starts = 0
  const f = muxFixture(() => (++starts > 2 ? Promise.resolve(page([1], 1)) : response.promise))
  const first = f.mux.fetchTopic({
    topicID: 'topic:app',
    limit: 1,
    signal: new AbortController().signal,
  })
  const second = f.mux.fetchTopic({
    topicID: 'topic:app',
    limit: 1,
    signal: new AbortController().signal,
  })
  try {
    expect(await f.run({ fetch: f.fetch })).toEqual({
      prefixUnknown: false,
      kind: 'continue',
      reason: 'busy',
      frontier: '000000000000',
    })
    expect(f.mux.outstandingAppRequests()).toHaveLength(2)
    expect(f.holder.budget.bytes()).toBe(1_572_864)
  } finally {
    response.resolve(page([], null))
    await Promise.all([first, second])
    await f.mux.dispose()
  }
})

test('a yielded no-cursor traversal never later claims a known prefix', async () => {
  const f = fixture()
  expect(await f.run({ frontier: null, budget: 1, pages: [page([4], 5)] })).toEqual({
    prefixUnknown: true,
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000004',
  })
  expect(await f.run({ frontier: position(4), pages: [page([5], 5)] })).toEqual({
    prefixUnknown: true,
    kind: 'prefix-unknown',
  })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000004', '000000000005'])
})

test('dropping releases traversal charges without another attempt', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1, 2], 2)],
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  expect(f.obligation.occurrences.size).toBe(2)
  expect(f.holder.budget.bytes()).toBe(2)
  f.reservation.releaseObligation(f.obligation)
  f.reservation.close()
  await Promise.resolve()
  expect(f.holder.budget.bytes()).toBe(0)
  expect(f.obligation.occurrences.size).toBe(2)
})

test.each(['before late fulfilment', 'after late fulfilment'] as const)(
  'closing %s retains traversal charges until the obligation is released after the underlying request settles',
  async (when) => {
    vi.useFakeTimers()
    const f = fixture()
    const response = defer<HubFetchTopicResult>()
    const attempt = f.run({ fetch: () => response.promise })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await attempt).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-stalled' })
    expect(f.holder.budget.bytes()).toBe(16_515_072)
    if (when === 'before late fulfilment') {
      f.reservation.close()
      expect(f.holder.budget.bytes()).toBe(16_515_072)
    }
    response.resolve(page([1, 2], 2))
    await vi.advanceTimersByTimeAsync(0)
    expect(f.obligation.occurrences.size).toBe(2)
    if (when === 'after late fulfilment') {
      expect(f.holder.budget.bytes()).toBe(2)
      f.reservation.close()
    }
    expect(f.holder.budget.bytes()).toBe(2)
    f.reservation.releaseObligation(f.obligation)
    await vi.advanceTimersByTimeAsync(0)
    expect(f.holder.budget.bytes()).toBe(0)
  },
)

test('a fresh obligation with the same key preserves an unknown prefix', async () => {
  const f = fixture()
  expect(await f.run({ frontier: null, budget: 1, pages: [page([4], 5)] })).toEqual({
    prefixUnknown: true,
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000004',
  })
  const fresh = { ...f.obligation, key: { ...f.obligation.key }, occurrences: new Map() }
  expect(await f.run({ obligation: fresh, frontier: position(4), pages: [page([5], 5)] })).toEqual({
    prefixUnknown: true,
    kind: 'prefix-unknown',
  })
})

test.each(['reopen', 'close and reopen', 'replacement'] as const)(
  'an unknown prefix survives reservation %s',
  async (lifecycle) => {
    const f = fixture()
    const first = await f.run({ frontier: null, budget: 1, pages: [page([2], 4)] })
    expect(first).toMatchObject({ kind: 'continue', frontier: '000000000002' })
    if (lifecycle !== 'reopen') f.reservation.close()
    const active =
      lifecycle === 'replacement'
        ? createDrainReservation({
            softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
            frameBytes: APP_DRAIN_FRAME_BYTES,
            budget: f.holder.budget,
          })
        : f.reservation
    active.open([], [])
    const fresh = { ...f.obligation, key: { ...f.obligation.key }, occurrences: new Map() }
    const result = await f.run({
      reservation: active,
      obligation: fresh,
      frontier: position(2),
      pages: [page([4], 4)],
    })
    expect(result).toMatchObject({ kind: 'prefix-unknown' })
    expect(first).toHaveProperty('prefixUnknown', true)
    expect(result).toHaveProperty('prefixUnknown', true)
  },
)

test('attempt results explicitly report prefix knowledge on failures and known continuations', async () => {
  const f = fixture()
  expect(await f.run({ budget: 0 })).toHaveProperty('prefixUnknown', false)
  expect(
    await f.run({
      frontier: null,
      fetch: async () => {
        throw new Error('offline')
      },
    }),
  ).toHaveProperty('prefixUnknown', true)
})

test.each(['reopen', 'replacement'] as const)(
  'unstaged occurrences stay charged on reservation %s',
  async (lifecycle) => {
    const f = fixture()
    expect(
      await f.run({
        pages: [page([1, 2], 2)],
        stage: async () => {
          throw new Error('offline')
        },
      }),
    ).toMatchObject({ kind: 'failed', reason: 'storage-failed' })
    expect(f.holder.budget.bytes()).toBe(2)
    f.reservation.close()
    expect(f.holder.budget.bytes()).toBe(2)
    const active =
      lifecycle === 'replacement'
        ? createDrainReservation({
            softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
            frameBytes: APP_DRAIN_FRAME_BYTES,
            budget: f.holder.budget,
          })
        : f.reservation
    active.open([], [])
    expect(f.holder.budget.bytes()).toBe(2)
    expect(await f.run({ reservation: active, pages: [page([], 2, true)] })).toMatchObject({
      kind: 'settled',
      frontier: '000000000002',
    })
    expect(f.staged.map((value) => value.position)).toEqual(['000000000001', '000000000002'])
    expect(f.holder.budget.bytes()).toBe(0)
    active.open([], [])
    expect(f.holder.budget.bytes()).toBe(0)
  },
)

test.each([
  { replacement: false, lateBeforeOpen: false },
  { replacement: true, lateBeforeOpen: false },
  { replacement: true, lateBeforeOpen: true },
])(
  'late bytes remain charged across reservation replacement: %j',
  async ({ replacement, lateBeforeOpen }) => {
    vi.useFakeTimers()
    const f = fixture()
    const response = defer<HubFetchTopicResult>()
    const attempt = f.run({ fetch: () => response.promise })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await attempt).toMatchObject({ kind: 'failed', reason: 'fetch-stalled' })
    f.reservation.close()
    if (lateBeforeOpen) {
      response.resolve(page([1, 2], 2))
      await vi.advanceTimersByTimeAsync(0)
      expect(f.holder.budget.bytes()).toBe(2)
    }
    const active = replacement
      ? createDrainReservation({
          softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
          frameBytes: APP_DRAIN_FRAME_BYTES,
          budget: f.holder.budget,
        })
      : f.reservation
    active.open([], [])
    if (!lateBeforeOpen) {
      expect(f.holder.budget.bytes()).toBe(16_515_072)
      response.resolve(page([1, 2], 2))
      await vi.advanceTimersByTimeAsync(0)
    }
    expect([...f.obligation.occurrences.values()].map((value) => value.bytes.byteLength)).toEqual([
      1, 1,
    ])
    expect(f.holder.budget.bytes()).toBe(2)
    await f.run({ reservation: active, pages: [page([], 2, true)] })
    expect(f.holder.budget.bytes()).toBe(0)
  },
)

test('conflicting fetched ciphertext is charged alongside holder bytes at the same position', async () => {
  const f = fixture()
  f.holder.add({ topicID: 'topic:app', logPosition: position(1), bytes: new Uint8Array(10) })
  expect(
    await f.run({
      pages: [page([1], 1)],
      stage: async () => {
        throw new Error('offline')
      },
    }),
  ).toMatchObject({ kind: 'failed', reason: 'storage-failed' })
  expect(f.holder.budget.bytes()).toBe(11)
  f.holder.release('topic:app', position(1))
  expect(f.holder.budget.bytes()).toBe(1)
  f.reservation.releaseObligation(f.obligation)
  await vi.waitFor(() => expect(f.holder.budget.bytes()).toBe(0))
})

test('a reconstructed obligation stages shared unsettled bytes after reservation replacement', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1], 1)],
      stage: async () => {
        throw new Error('offline')
      },
    }),
  ).toMatchObject({ kind: 'failed', reason: 'storage-failed' })
  const original = [...f.obligation.occurrences.values()][0]
  f.reservation.close()
  const replacement = createDrainReservation({
    softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
    frameBytes: APP_DRAIN_FRAME_BYTES,
    budget: f.holder.budget,
  })
  replacement.open([], [])
  const fresh = { ...f.obligation, key: { ...f.obligation.key }, occurrences: new Map() }
  const result = await f.run({
    reservation: replacement,
    obligation: fresh,
    frontier: position(1),
    pages: [page([], 1, true)],
  })
  expect(f.staged).toEqual([original])
  expect(f.staged[0]?.bytes).toBe(original?.bytes)
  expect(result).toMatchObject({ kind: 'settled', frontier: '000000000001' })
  expect(f.holder.budget.bytes()).toBe(0)
})

test('a predecessor response arriving during replacement staging prevents settlement', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const response = defer<HubFetchTopicResult>()
  const predecessor = f.run({ fetch: () => response.promise })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await predecessor).toMatchObject({ kind: 'failed', reason: 'fetch-stalled' })
  f.reservation.close()
  const replacement = createDrainReservation({
    softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
    frameBytes: APP_DRAIN_FRAME_BYTES,
    budget: f.holder.budget,
  })
  replacement.open([], [])
  const fresh = { ...f.obligation, key: { ...f.obligation.key }, occurrences: new Map() }
  const staging = defer<'staged'>()
  const attempt = f.run({
    reservation: replacement,
    obligation: fresh,
    pages: [page([2], 2)],
    stage: async (value) => {
      f.staged.push(value)
      return staging.promise
    },
  })
  await vi.waitFor(() => expect(f.staged.map((value) => value.position)).toEqual(['000000000002']))
  response.resolve(page([1], 1))
  await vi.advanceTimersByTimeAsync(0)
  staging.resolve('staged')
  expect(await attempt).toMatchObject({
    kind: 'continue',
    reason: 'budget',
    frontier: '000000000002',
  })
  expect(f.holder.budget.bytes()).toBe(1)
  expect(
    await f.run({
      reservation: replacement,
      obligation: fresh,
      frontier: position(2),
      pages: [page([], 2)],
    }),
  ).toMatchObject({ kind: 'settled', frontier: '000000000002' })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000002', '000000000001'])
  expect(f.holder.budget.bytes()).toBe(0)
})

test('mux ticket observation keeps intake unavailable until staging settles', async () => {
  const f = muxFixture(async () => page([1], 1), false)
  const staging = defer<'staged'>()
  f.holder.add({
    topicID: 'topic:other',
    logPosition: position(1),
    bytes: new Uint8Array(16_777_215),
  })
  const snapshots: Array<number> = []
  const unsubscribe = f.holder.budget.subscribe(() => snapshots.push(f.holder.budget.bytes()))
  let wakes = 0
  f.mux.onAppFetchAvailable(() => {
    wakes += 1
  })
  await vi.waitFor(() => expect(wakes).toBe(1))
  const initialWakes = wakes
  const attempt = f.run({
    fetch: f.fetch,
    stage: async (value) => {
      f.staged.push(value)
      return staging.promise
    },
  })
  try {
    await vi.waitFor(() => expect(f.staged).toHaveLength(1))
    expect(f.holder.budget.bytes()).toBe(16_777_216)
    expect(snapshots.every((bytes) => bytes >= 16_777_216)).toBe(true)
    expect(wakes).toBe(initialWakes)
    expect(f.mux.observing()).toBe(false)
  } finally {
    staging.resolve('staged')
    await attempt
    unsubscribe()
    await f.mux.dispose()
  }
  expect(f.holder.budget.bytes()).toBe(16_777_215)
  expect(wakes).toBeGreaterThan(initialWakes)
})

test('mux ticket observes an entire late response without an ingress holder observer', async () => {
  vi.useFakeTimers()
  const response = defer<HubFetchTopicResult>()
  const f = muxFixture(() => response.promise, false)
  f.holder.add({
    topicID: 'topic:other',
    logPosition: position(1),
    bytes: new Uint8Array(16_777_215),
  })
  try {
    const attempt = f.run({ fetch: f.fetch })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await attempt).toMatchObject({ kind: 'failed', reason: 'fetch-stalled' })
    expect(f.calls[0]?.limit).toBe(1)
    response.resolve(page([1, 2], 2))
    await vi.advanceTimersByTimeAsync(0)
    expect([...f.obligation.occurrences.values()].map((value) => value.position)).toEqual([
      '000000000001',
      '000000000002',
    ])
    expect(f.holder.budget.bytes()).toBe(16_777_217)
    expect(f.mux.outstandingAppRequests()).toEqual([])
  } finally {
    await f.mux.dispose()
  }
})

test('a wrapped abort signal keeps the existing traversal reservation', async () => {
  const f = muxFixture(async () => page([1], 1))
  f.holder.add({
    topicID: 'topic:other',
    logPosition: position(1),
    bytes: new Uint8Array(16_777_215),
  })
  try {
    expect(
      await f.run({
        fetch: (after, limit, signal, ticket) =>
          f.fetch(after, limit, AbortSignal.any([signal]), ticket),
      }),
    ).toEqual({
      prefixUnknown: false,
      kind: 'settled',
      frontier: '000000000001',
    })
    expect(f.holder.budget.bytes()).toBe(16_777_216)
    f.holder.release('topic:app', position(1))
    expect(f.holder.budget.bytes()).toBe(16_777_215)
  } finally {
    await f.mux.dispose()
  }
})

test('evicted traversal occurrences keep epoch information when added to the obligation set', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1], 1)],
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  const occurrences = [...f.obligation.occurrences.values()]
  expect(occurrences.map((occurrence) => occurrence.epoch)).toEqual([1])
  const other: Obligation = {
    ...f.obligation,
    segmentAnchorEpoch: 2,
    evicted: [2],
    occurrences: new Map(),
  }
  const set = createObligationSet()
  set.seed({
    obligations: [f.obligation, other],
    heldFrames: [],
    openOnce: [],
    unmatchedPending: [],
    frameEpoch: () => null,
  })
  for (const occurrence of occurrences) set.add(occurrence)
  expect(other.occurrences.size).toBe(0)
  expect(f.obligation.occurrences.size).toBe(1)
})

test('dropping an obligation releases its charges and never recharges its late response', async () => {
  vi.useFakeTimers()
  const f = fixture()
  const other: Obligation = { ...f.obligation, protocol: 'other', occurrences: new Map() }
  expect(
    await f.run({
      obligation: other,
      pages: [page([2], 2)],
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  const response = defer<HubFetchTopicResult>()
  const attempt = f.run({ fetch: () => response.promise })
  await vi.advanceTimersByTimeAsync(10_000)
  expect(await attempt).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'fetch-stalled' })
  f.reservation.releaseObligation({ ...f.obligation, key: { ...f.obligation.key } })
  response.resolve(page([1], 1))
  await vi.advanceTimersByTimeAsync(0)
  expect(f.obligation.occurrences.size).toBe(0)
  expect(f.holder.budget.bytes()).toBe(1)
  expect(f.reservation.active()).toBe(true)
  f.reservation.releaseObligation(other)
  await vi.advanceTimersByTimeAsync(0)
  expect(f.holder.budget.bytes()).toBe(0)
})

test('a fresh occurrence object settles the same retained occurrence key', async () => {
  const f = fixture()
  expect(
    await f.run({
      pages: [page([1], 1)],
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  expect(f.holder.budget.bytes()).toBe(1)
  const fresh: Obligation = {
    ...f.obligation,
    occurrences: new Map(
      [...f.obligation.occurrences].map(([id, value]) => [
        id,
        { ...value, bytes: value.bytes.slice() },
      ]),
    ),
  }
  expect(await f.run({ obligation: fresh, pages: [page([], 1, true)] })).toEqual({
    prefixUnknown: false,
    kind: 'settled',
    frontier: '000000000001',
  })
  expect(f.staged.map((value) => value.position)).toEqual(['000000000001'])
  expect(f.holder.budget.bytes()).toBe(0)
})

test('a multi-epoch traversal preserves the classified epoch rather than the segment anchor', async () => {
  const f = fixture()
  f.obligation.evicted = [1, 2]
  expect(
    await f.run({
      pages: [page([1], 1)],
      classify: () => ({ kind: 'evicted', epoch: 2 }),
      stage: async () => {
        throw new Error('storage unavailable')
      },
    }),
  ).toEqual({ prefixUnknown: false, kind: 'failed', reason: 'storage-failed' })
  const occurrences = [...f.obligation.occurrences.values()]
  expect(occurrences.map((value) => value.epoch)).toEqual([2])
  const other: Obligation = {
    ...f.obligation,
    transition: 'commit:other',
    evicted: [1],
    occurrences: new Map(),
  }
  const set = createObligationSet()
  set.seed({
    obligations: [f.obligation, other],
    heldFrames: [],
    openOnce: [],
    unmatchedPending: [],
    frameEpoch: () => null,
  })
  for (const occurrence of occurrences) set.add(occurrence)
  expect(other.occurrences.size).toBe(0)
})

test.each([
  { name: 'ambiguous string', classify: (): DrainClassification => 'evicted' },
  { name: 'unrelated epoch', classify: (): DrainClassification => ({ kind: 'evicted', epoch: 3 }) },
])('an unusable eviction classification retains bytes and fails: $name', async ({ classify }) => {
  const f = fixture()
  f.obligation.evicted = [1, 2]
  expect(await f.run({ pages: [page([1, 2], 2)], classify })).toEqual({
    prefixUnknown: false,
    kind: 'failed',
    reason: 'fetch-failed',
  })
  expect([...f.obligation.occurrences.values()].map((value) => value.position)).toEqual([
    '000000000001',
    '000000000002',
  ])
  expect(f.staged).toEqual([])
  expect(f.holder.budget.bytes()).toBe(2)
  f.reservation.releaseObligation(f.obligation)
  f.reservation.close()
  await Promise.resolve()
  expect(f.holder.budget.bytes()).toBe(0)
})
