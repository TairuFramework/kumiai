import type { StoredMessage } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import type { CoverageToken, EvictionReport } from '../src/admission.js'
import { createAppLane } from '../src/app-lane.js'
import { FrameEpochError } from '../src/crypto.js'
import {
  createObligationSet,
  enumerateObligations,
  type ObligationInventory,
  type ObligationSegment,
} from '../src/drain-obligations.js'
import { createOpenOnceInventory } from '../src/open-once.js'
import { APP_TOPIC_LABEL } from '../src/topic.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat } from './fixtures/peer.js'

const report: EvictionReport = {
  key: { groupID: 'drain-group', incarnation: 2 },
  lifecycleGeneration: 3,
  transition: 'commit:retention-advance',
  path: 'received',
  fromEpoch: 10,
  toEpoch: 11,
  removal: false,
  evicted: [2, 5],
}

function enumerate(segments: Array<ObligationSegment>, relevantProtocols = new Set(['chat'])) {
  return enumerateObligations({ report, relevantProtocols, segments })
}

function message(epoch: number, position = '000000000001', topicID = 'topic:chat'): StoredMessage {
  return {
    topicID,
    sequenceID: '000000000099',
    logPosition: position,
    senderDID: 'alice',
    payload: new Uint8Array([epoch]),
  }
}

function inventory(overrides: Partial<ObligationInventory> = {}): ObligationInventory {
  return {
    obligations: enumerate([
      { anchorEpoch: 1, departedAt: null, topics: new Map([['chat', 'topic:chat']]) },
    ]),
    heldFrames: [],
    openOnce: [],
    unmatchedPending: [],
    frameEpoch: (bytes) => (bytes[0] === 255 ? null : (bytes[0] ?? null)),
    ...overrides,
  }
}

// Removing protocol relevance would obligate a protocol with no retained-log handler.
test('protocol without retained handler is not obligated', () => {
  const obligations = enumerate([
    {
      anchorEpoch: 1,
      departedAt: null,
      topics: new Map([
        ['chat', 'topic:chat'],
        ['signals', 'topic:signals'],
      ]),
    },
  ])
  expect(obligations.map(({ protocol, topicID }) => ({ protocol, topicID }))).toEqual([
    { protocol: 'chat', topicID: 'topic:chat' },
  ])
  expect(obligations[0]).toEqual({
    key: { groupID: 'drain-group', incarnation: 2 },
    lifecycleGeneration: 3,
    transition: 'commit:retention-advance',
    protocol: 'chat',
    segmentAnchorEpoch: 1,
    topicID: 'topic:chat',
    evicted: [2, 5],
    occurrences: new Map(),
  })
})

test('departing segment overlapping evicted is included', () => {
  const obligations = enumerate([
    { anchorEpoch: 1, departedAt: 3, topics: new Map([['chat', 'topic:old']]) },
    { anchorEpoch: 3, departedAt: 5, topics: new Map([['chat', 'topic:between']]) },
    { anchorEpoch: 5, departedAt: 9, topics: new Map([['chat', 'topic:next']]) },
    { anchorEpoch: 9, departedAt: null, topics: new Map([['chat', 'topic:current']]) },
  ])
  // The departing endpoint is exclusive. Sparse evicted epochs must not form a continuous range.
  expect(obligations.map(({ topicID }) => topicID)).toEqual(['topic:old', 'topic:next'])
})

test('segment in doubt is included', () => {
  const obligations = enumerate([
    {
      anchorEpoch: 9,
      departedAt: null,
      inDoubt: true,
      topics: new Map([['chat', 'topic:uncertain']]),
    },
    { anchorEpoch: 9, departedAt: 8, topics: new Map([['chat', 'topic:inconsistent']]) },
  ])
  expect(obligations.map(({ topicID }) => topicID)).toEqual([
    'topic:uncertain',
    'topic:inconsistent',
  ])
})

test('inventory seeding adds occurrences with evicted epochs only', () => {
  const queued = createOpenOnceInventory()
  queued.add({ topicID: 'topic:chat', logPosition: '000000000002', bytes: new Uint8Array([5]) })
  queued.add({ topicID: 'topic:chat', logPosition: '000000000005', bytes: new Uint8Array([4]) })
  const set = createObligationSet()
  set.seed(
    inventory({
      heldFrames: [
        {
          protocol: 'chat',
          topicID: 'topic:chat',
          position: '000000000001',
          segment: 1,
          bytes: new Uint8Array([2]),
        },
        {
          protocol: 'chat',
          topicID: 'topic:chat',
          position: '000000000004',
          segment: 1,
          bytes: new Uint8Array([11]),
        },
      ],
      openOnce: queued.entries(),
      unmatchedPending: [
        message(2, '000000000003'),
        message(10, '000000000006'),
        message(2, '000000000007', 'topic:other'),
      ],
    }),
  )
  const occurrences = [...(set.open()[0]?.occurrences.values() ?? [])]
  expect(occurrences.map(({ position, epoch }) => ({ position, epoch }))).toEqual([
    { position: '000000000001', epoch: 2 },
    { position: '000000000002', epoch: 5 },
    { position: '000000000003', epoch: 2 },
  ])
  expect(occurrences.map(({ bytes }) => [...bytes])).toEqual([[2], [5], [2]])
})

test('observe bumps version only for relevant evicted epochs', () => {
  const set = createObligationSet()
  set.seed(inventory())
  const before = set.version()
  set.observe(message(11), 11)
  set.observe(message(2, '000000000002', 'topic:other'), 2)
  set.observe({ ...message(2), logPosition: undefined }, 2)
  expect(set.version()).toBe(before)
  set.observe(message(2, '000000000003'), 2)
  expect(set.version()).toBe(before + 1)
  expect([...(set.open()[0]?.occurrences.values() ?? [])]).toEqual([
    { topicID: 'topic:chat', position: '000000000003', bytes: new Uint8Array([2]), epoch: 2 },
  ])
})

test('unknown epoch is retained in every open obligation for its topic', () => {
  const set = createObligationSet()
  const first = inventory()
  const [obligation] = first.obligations
  expect(obligation).toBeDefined()
  if (obligation == null) throw new Error('Missing initial obligation')
  const second = {
    ...obligation,
    transition: 'commit:removal',
    evicted: [10],
    occurrences: new Map(),
  }
  set.seed({ ...first, obligations: [...first.obligations, second] })
  const before = set.version()
  set.observe(message(255), null)
  expect(set.version()).toBe(before + 1)
  expect(
    set.open().map(({ occurrences }) => [...occurrences.values()].map(({ epoch }) => epoch)),
  ).toEqual([[null], [null]])
  set.observe(message(10, '000000000002'), 10)
  expect(set.open().map(({ occurrences }) => occurrences.size)).toEqual([1, 2])
})

test('seeding decodes unknown epochs and in-doubt held frames without guessing their segment', () => {
  const set = createObligationSet()
  set.seed(
    inventory({
      heldFrames: [
        {
          protocol: 'chat',
          topicID: 'topic:chat',
          position: '000000000001',
          segment: null,
          bytes: new Uint8Array([2]),
        },
      ],
      openOnce: [
        { topicID: 'topic:chat', logPosition: '000000000002', bytes: new Uint8Array([255]) },
      ],
      unmatchedPending: [message(255, '000000000003')],
    }),
  )
  expect(set.open()).toHaveLength(1)
  expect([...(set.open()[0]?.occurrences.values() ?? [])].map(({ epoch }) => epoch)).toEqual([
    2,
    null,
    null,
  ])
})

test('in-doubt held frame on an otherwise unobligated topic yields an obligation holding the occurrence', () => {
  const heldFrames = [
    {
      protocol: 'chat',
      topicID: 'topic:no-anchor',
      position: '000000000001',
      segment: null,
      bytes: new Uint8Array([2]),
    },
    {
      protocol: 'signals',
      topicID: 'topic:signals',
      position: '000000000002',
      segment: null,
      bytes: new Uint8Array([2]),
    },
    {
      protocol: 'chat',
      topicID: 'topic:known',
      position: '000000000003',
      segment: 1,
      bytes: new Uint8Array([2]),
    },
  ]
  const params = { report, relevantProtocols: new Set(['chat']), segments: [], heldFrames }
  const set = createObligationSet()
  set.seed(inventory({ obligations: enumerateObligations(params), heldFrames }))
  expect(set.open()).toEqual([
    {
      key: { groupID: 'drain-group', incarnation: 2 },
      lifecycleGeneration: 3,
      transition: 'commit:retention-advance',
      protocol: 'chat',
      segmentAnchorEpoch: null,
      topicID: 'topic:no-anchor',
      evicted: [2, 5],
      occurrences: expect.any(Map),
    },
  ])
  expect([...(set.open()[0]?.occurrences.values() ?? [])]).toEqual([
    {
      topicID: 'topic:no-anchor',
      position: '000000000001',
      bytes: new Uint8Array([2]),
      epoch: 2,
    },
  ])
})

test('adding occurrences retains conflicting bytes and distinct positions while deduplicating inventory copies', () => {
  const set = createObligationSet()
  set.seed(inventory())
  const occurrence = {
    topicID: 'topic:chat',
    position: '000000000001',
    bytes: new Uint8Array([2]),
    epoch: 2,
  }
  const before = set.version()
  set.add(occurrence)
  set.add({ ...occurrence, bytes: new Uint8Array([2]) })
  expect(set.open()[0]?.occurrences.size).toBe(1)
  expect(set.version()).toBe(before + 1)
  set.add({ ...occurrence, bytes: new Uint8Array([2, 42]) })
  set.add({ ...occurrence, position: '000000000002' })
  expect(set.open()[0]?.occurrences.size).toBe(3)
  expect(set.version()).toBe(before + 3)
})

test('replayed duplicate after admission leaves the obligation version unchanged', () => {
  const set = createObligationSet()
  const snapshot = inventory({ unmatchedPending: [message(2)] })
  set.seed(snapshot)
  const token: CoverageToken = {
    basis: 'coverage',
    key: report.key,
    lifecycleGeneration: report.lifecycleGeneration,
    transition: report.transition,
    version: set.version(),
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  }
  set.observe(message(2), 2)
  expect(set.version()).toBe(token.version)
  set.seed(inventory({ unmatchedPending: [message(2)] }))
  expect(set.version()).toBe(token.version)
  expect(set.open()[0]?.occurrences.size).toBe(1)

  const [first] = set.open()
  if (first == null) throw new Error('Missing initial obligation')
  set.seed(
    inventory({
      obligations: [{ ...first, transition: 'commit:removal', occurrences: new Map() }],
    }),
  )
  const before = set.version()
  set.observe(message(2), 2)
  expect(set.version()).toBe(before + 1)
  expect(set.open().map(({ occurrences }) => occurrences.size)).toEqual([1, 1])
  set.observe(message(2), 2)
  expect(set.version()).toBe(before + 1)
})

test('repeated seeding keeps existing obligations and an empty eviction set creates none', () => {
  const set = createObligationSet()
  set.seed(inventory())
  set.observe(message(2), 2)
  set.seed(inventory())
  expect(set.open()).toHaveLength(1)
  expect(set.open()[0]?.occurrences.size).toBe(1)
  expect(
    enumerateObligations({
      report: { ...report, evicted: [] },
      relevantProtocols: new Set(['chat']),
      segments: [
        {
          anchorEpoch: 1,
          departedAt: null,
          inDoubt: true,
          topics: new Map([['chat', 'topic:chat']]),
        },
      ],
    }),
  ).toEqual([])
})

test('heldFrames retains sealed staged bytes without a cursor or current/departing anchor', () => {
  const lane = createAppLane(
    testAppLaneParams({
      mux: {
        retainTopic() {},
        fetchTopic: async () => ({ messages: [], head: null, oldest: null, gap: false }),
      } as never,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
      localDID: 'bob',
      protocols: { chat },
      retentionSeconds: 60,
      anchor: () => ({ epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }),
      groupID: () => 'drain-group',
      groupKey: report.key,
      appliedEpoch: () => 1,
    }),
  )
  const pushed = message(2, '000000000001', 'topic:no-anchor')
  try {
    lane.note(
      'chat',
      pushed.topicID,
      pushed,
      new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 }),
    )
    expect(lane.heldFrames()).toEqual([
      {
        protocol: 'chat',
        topicID: 'topic:no-anchor',
        position: '000000000001',
        bytes: pushed.payload,
        segment: null,
      },
    ])
    const heldFrames = lane.heldFrames()
    const set = createObligationSet()
    set.seed(
      inventory({
        obligations: enumerateObligations({
          report,
          relevantProtocols: new Set(['chat']),
          segments: [],
          heldFrames,
        }),
        heldFrames,
      }),
    )
    expect(set.open()).toHaveLength(1)
    expect(set.open()[0]?.segmentAnchorEpoch).toBeNull()
    expect([...(set.open()[0]?.occurrences.values() ?? [])]).toEqual([
      {
        topicID: 'topic:no-anchor',
        position: '000000000001',
        bytes: new Uint8Array([2]),
        epoch: 2,
      },
    ])
  } finally {
    lane.dispose()
  }
})
