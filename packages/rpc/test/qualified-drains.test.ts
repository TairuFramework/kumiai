import { type BusEvents, encodeEventFrame } from '@kumiai/broadcast'
import { createMemoryPeerStores, createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'
import { EventEmitter } from '@sozai/event'
import { expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane } from '../src/app-lane.js'
import type { GroupCryptoUnwrapParams, PendingAppFrame } from '../src/crypto.js'
import { createHubMux } from '../src/hub-mux.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

test('parent thirty does not cover child twenty', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const anchor = { secret: new Uint8Array(32).fill(1), epoch: 1 }
  const topicID = protocolTopic({ ...anchor, protocol: 'chat' })
  let nodeID = 'P'
  const store = createMemoryPeerStores().appCursorStore
  const opened: Array<string> = []
  const fetch = vi.spyOn(mux, 'fetchTopic').mockImplementation(async () => ({
    messages: [
      {
        topicID,
        sequenceID: nodeID === 'P' ? '30' : '20',
        senderDID: 'alice',
        payload: await sender.wrap({
          bytes: encodeEventFrame({ prc: 'posted', data: {} }),
          aad: encodeAppAAD({ topicID, intent: 'log' }),
        }),
      },
    ],
    head: nodeID === 'P' ? '30' : '20',
    oldest: null,
    gap: false,
  }))
  const lane = createAppLane({
    logSource: 'hub:A',
    mux,
    crypto: {
      ...crypto,
      unwrap: async (params) => {
        opened.push(nodeID === 'P' ? 'P30' : 'C20')
        return crypto.unwrap(params)
      },
    },
    localDID: 'bob',
    protocols: {
      chat: defineGroupProtocol({
        posted: { type: 'event', retain: 'log', data: { type: 'object' } },
      }),
    },
    eventHandlers: new Map([['chat', new EventEmitter()]]),
    retentionSeconds: 60,
    anchor: () => anchor,
    groupID: () => 'group',
    appCursorStore: store,
    cursorKey: async () => ({
      source: 'hub:A',
      topicID,
      authority: { audience: 'hub', chainID: 'chain', nodeID },
    }),
  })
  await lane.deliver()
  nodeID = 'C'
  await lane.deliver()
  expect(opened).toEqual(['P30', 'C20'])
  const firstChildFetch = fetch.mock.calls[1]?.[0]
  expect(firstChildFetch?.after).toBeUndefined()
  expect(firstChildFetch).toMatchObject({ node: 'C', requireBound: 'chain', bound: true })
  for (const [nodeID, position] of [
    ['P', '30'],
    ['C', '20'],
  ])
    expect(
      await store.load({
        source: 'hub:A',
        topicID,
        authority: { audience: 'hub', chainID: 'chain', nodeID: nodeID as string },
      }),
    ).toBe(position)
  lane.dispose()
  await mux.dispose()
})

test('source keys isolate hubs and loopback without authority fallback', async () => {
  const host = createMemoryPeerStoresFixture()
  const store = host.stores.appCursorStore
  const key = {
    source: 'hub:A',
    topicID: 'same',
    authority: { audience: 'hub', chainID: 'chain', nodeID: 'P' },
  }
  await store.save({ ...key, position: '30' })
  expect(await host.isolatedHost().stores.appCursorStore.load(key)).toBeNull()
  expect(await (await host.reopen()).appCursorStore.load(key)).toBe('30')
  for (const differentSourceKey of [
    { ...key, source: 'hub:B' },
    { ...key, source: 'loopback:A' },
    { ...key, authority: { ...key.authority, nodeID: 'C' } },
    { ...key, authority: { ...key.authority, audience: 'other' } },
    { ...key, authority: { ...key.authority, chainID: 'other' } },
    { source: key.source, topicID: key.topicID },
  ])
    expect(await store.load(differentSourceKey)).toBeNull()
})

test('explicit bound gaps ignore sparse or empty metadata', async () => {
  const noticesForGapFalse: Array<unknown> = []
  const noticesForGapTrue: Array<unknown> = []
  for (const gap of [false, true]) {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    vi.spyOn(mux, 'fetchTopic').mockResolvedValue({ messages: [], oldest: '20', head: '30', gap })
    const lane = createAppLane({
      logSource: 'hub:A',
      mux,
      crypto: createFakeCrypto(),
      localDID: 'bob',
      protocols: { chat: defineGroupProtocol({ posted: { type: 'event', retain: 'log' } }) },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      anchor: () => ({ secret: new Uint8Array(32), epoch: 1 }),
      groupID: () => 'group',
      appCursorStore: { load: async () => '10', save: async () => {} },
      cursorKey: async (topicID) => ({
        source: 'hub:A',
        topicID,
        authority: { audience: 'hub', chainID: 'chain', nodeID: 'child' },
      }),
      onAppWindowPruned: (notice) => {
        ;(gap ? noticesForGapTrue : noticesForGapFalse).push(notice)
      },
    })
    await lane.deliver()
    lane.dispose()
    await mux.dispose()
  }
  expect(noticesForGapFalse).toEqual([])
  expect(noticesForGapTrue).toHaveLength(1)
})

function historyFixture() {
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const store = createMemoryPeerStores().appCursorStore
  const anchor = { secret: new Uint8Array(32).fill(1), epoch: 1 }
  const topicID = protocolTopic({ ...anchor, protocol: 'chat' })
  const key = (nodeID: string) => ({
    source: 'hub:A',
    topicID,
    authority: { audience: 'hub', chainID: 'chain', nodeID },
  })
  let nodeID = 'P'
  let source = 'hub:A'
  let bound = true
  let stored = true
  const order: Array<string> = []
  const senders = {
    1: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
    2: createFakeCrypto({ epoch: 2, localDID: 'alice' }),
  }
  const frames = new Map<string, Uint8Array>()
  let frameEpoch: 1 | 2 = 1
  const seal = async (sequenceID: string): Promise<Uint8Array> => {
    const id = `${source}:${nodeID}:${sequenceID}`
    const existing = frames.get(id)
    if (existing != null) return existing
    const payload = await senders[frameEpoch].wrap({
      bytes: encodeEventFrame({ prc: 'posted', data: { nodeID, sequenceID } }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    frames.set(id, payload)
    return payload
  }
  let positions: Array<string> = []
  let gap = false
  let oldest: string | null = null
  let head: string | null = null
  const fetch = vi.spyOn(mux, 'fetchTopic').mockImplementation(async (params) => {
    order.push(`fetch:${params.node}`)
    return {
      messages: await Promise.all(
        positions
          .filter((p) => params.after == null || p > params.after)
          .map(async (sequenceID) => ({
            topicID,
            sequenceID,
            senderDID: 'alice',
            payload: await seal(sequenceID),
          })),
      ),
      head,
      oldest,
      gap,
    }
  })
  const prepare = vi.fn(async () => {
    order.push(`prepare:${nodeID}`)
    return bound ? ('bound' as const) : ('empty' as const)
  })
  const opened = vi.fn()
  const notices = vi.fn()
  const delivered = vi.fn()
  const pendingRecords: Array<Array<PendingAppFrame>> = []
  const epochSetters: Array<(epoch: number) => void> = []
  const makeLane = (qualified = true, durable = false) => {
    const events = new EventEmitter<BusEvents>()
    events.on('posted', delivered)
    const records: Array<PendingAppFrame> = []
    const crypto = createFakeCrypto({
      epoch: 1,
      localDID: 'bob',
      ...(durable
        ? {
            pending: {
              persistOpened: async (_state: Uint8Array, record: PendingAppFrame) => {
                records.push(record)
              },
              list: async () => [...records],
              complete: async (id: string) => {
                const index = records.findIndex((record) => record.frame.id === id)
                if (index !== -1) records.splice(index, 1)
              },
            },
          }
        : {}),
    })
    pendingRecords.push(records)
    epochSetters.push(crypto.setEpoch)
    return createAppLane({
      logSource: source,
      mux,
      crypto: {
        ...crypto,
        unwrap: async (p) => {
          opened(nodeID)
          return crypto.unwrap(p)
        },
      },
      localDID: 'bob',
      protocols: {
        chat: defineGroupProtocol({
          posted: { type: 'event', retain: 'log', data: { type: 'object' } },
        }),
      },
      eventHandlers: new Map([['chat', events]]),
      retentionSeconds: 60,
      anchor: () => anchor,
      groupID: () => 'group',
      ...(stored ? { appCursorStore: store } : {}),
      prepare,
      ...(qualified ? { cursorKey: async () => ({ ...key(nodeID), source }) } : {}),
      onAppWindowPruned: notices,
    })
  }
  return {
    mux,
    store,
    key,
    fetch,
    prepare,
    opened,
    delivered,
    notices,
    order,
    makeLane,
    records: () => pendingRecords.flat(),
    setEpoch: (epoch: number) => {
      for (const setEpoch of epochSetters) setEpoch(epoch)
    },
    setFrameEpoch: (epoch: 1 | 2) => {
      frameEpoch = epoch
    },
    setNode: (value: string) => {
      nodeID = value
    },
    setSource: (value: string) => {
      source = value
    },
    setBound: (value: boolean) => {
      bound = value
    },
    setStored: (value: boolean) => {
      stored = value
    },
    page: (
      values: Array<string>,
      metadata: { gap?: boolean; oldest?: string | null; head?: string | null } = {},
    ) => {
      positions = values
      gap = metadata.gap ?? false
      oldest = metadata.oldest ?? null
      head = metadata.head ?? values.at(-1) ?? null
    },
  }
}

test.each([false, true])(
  'bound=%s preparation precedes qualified fetches at each installed node',
  async (bound) => {
    const f = historyFixture()
    const lane = f.makeLane()
    f.setBound(bound)
    for (const node of ['P', 'C']) {
      f.setNode(node)
      f.page(['20'])
      await lane.deliver()
      lane.reset()
    }
    const expected = bound ? ['P', 'C'] : []
    expect(f.opened.mock.calls.map(([node]) => node)).toEqual(expected)
    expect(f.fetch.mock.calls.map(([p]) => p.node)).toEqual(expected)
    expect(f.prepare).toHaveBeenCalledTimes(2)
    for (const [params] of f.fetch.mock.calls) {
      expect(params).toMatchObject({ requireBound: 'chain', bound: true })
      expect(params.after).toBeUndefined()
      expect(f.order.indexOf(`prepare:${params.node}`)).toBeLessThan(
        f.order.indexOf(`fetch:${params.node}`),
      )
    }
    expect(f.notices).not.toHaveBeenCalled()
    lane.dispose()
    await f.mux.dispose()
  },
)

test.each(['startup', 'replay', 'catch-up'])(
  '%s drain prepares at each actual anchor even after empty history',
  async () => {
    const f = historyFixture()
    const lane = f.makeLane()
    f.setBound(false)
    await lane.deliver()
    expect(f.fetch).not.toHaveBeenCalled()
    f.setBound(true)
    f.page(['20'])
    await lane.deliver()
    lane.reset()
    f.setNode('C')
    await lane.deliver()
    expect(f.opened.mock.calls).toEqual([['P'], ['C']])
    expect(f.prepare).toHaveBeenCalledTimes(3)
    expect(f.order).toEqual(['prepare:P', 'prepare:P', 'fetch:P', 'prepare:C', 'fetch:C'])
    lane.dispose()
    await f.mux.dispose()
  },
)

test.each(['empty', 'sparse', 'head-only', 'explicit-gap'])(
  '%s metadata only reports explicit bound loss',
  async (variant) => {
    const f = historyFixture()
    await f.store.save({ ...f.key('P'), position: '10' })
    f.page(variant === 'sparse' ? ['20'] : [], {
      oldest: variant === 'head-only' ? null : '20',
      head: '30',
      gap: variant === 'explicit-gap',
    })
    const lane = f.makeLane()
    await lane.deliver()
    expect(f.notices).toHaveBeenCalledTimes(variant === 'explicit-gap' ? 1 : 0)
    expect(f.fetch.mock.calls[0]?.[0]).toMatchObject({
      after: '10',
      node: 'P',
      bound: true,
      requireBound: 'chain',
    })
    lane.dispose()
    await f.mux.dispose()
  },
)

test.each([
  { gap: true, positions: [] },
  { gap: false, positions: [] },
  { gap: true, positions: ['20'] },
  { gap: false, positions: ['20'] },
])(
  'first exact-node read reports gap=$gap with positions=$positions',
  async ({ gap, positions }) => {
    const f = historyFixture()
    f.page(positions, { gap, head: positions.at(-1) ?? '30', oldest: positions[0] ?? null })
    const lane = f.makeLane()
    try {
      expect(await f.store.load(f.key('P'))).toBeNull()
      await lane.deliver()
      expect(f.fetch.mock.calls[0]?.[0].after).toBeUndefined()
      expect(f.notices.mock.calls).toEqual(
        gap
          ? [[{ groupID: 'group', protocol: 'chat', cursor: '', oldest: positions[0] ?? null }]]
          : [],
      )
    } finally {
      lane.dispose()
      await f.mux.dispose()
    }
  },
)

test('unanchored first read keeps the existing gap notification contract', async () => {
  const f = historyFixture()
  const lane = f.makeLane(false)
  try {
    f.page([], { gap: true, head: '30' })
    await lane.deliver()
    expect(f.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    expect(f.notices).not.toHaveBeenCalled()
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test.each(
  [true, false].flatMap((qualified) =>
    [true, false].flatMap((landed) => [true, false].map((reset) => ({ qualified, landed, reset }))),
  ),
)(
  'rejected cursor save reconciles qualified=$qualified landed=$landed reset=$reset',
  async ({ qualified, landed, reset }) => {
    const f = historyFixture()
    const key = qualified ? f.key('P') : { source: 'hub:A', topicID: f.key('P').topicID }
    await f.store.save({ ...key, position: '10' })
    const load = vi.spyOn(f.store, 'load')
    const persist = f.store.save.bind(f.store)
    const save = vi.spyOn(f.store, 'save').mockImplementationOnce(async (params) => {
      if (landed) await persist(params)
      throw new Error('cursor write rejected')
    })
    const lane = f.makeLane(qualified)
    try {
      f.page(['20'])
      await expect(lane.deliver()).rejects.toThrow('cursor write rejected')
      expect(await f.store.load(key)).toBe(landed ? '20' : '10')
      load.mockClear()
      f.page([])
      if (reset) lane.reset()
      await lane.deliver()
      expect(load.mock.calls).toEqual([[key]])
      expect(await f.store.load(key)).toBe('20')
      expect(save.mock.calls).toEqual(
        Array.from({ length: landed ? 1 : 2 }, () => [{ ...key, position: '20' }]),
      )
      expect(f.opened).toHaveBeenCalledTimes(1)
      expect(f.delivered).toHaveBeenCalledTimes(1)
    } finally {
      lane.dispose()
      await f.mux.dispose()
    }
  },
)

test('failed durable reconciliation blocks new reads and delivery until it can retry', async () => {
  const f = historyFixture()
  const lane = f.makeLane()
  const save = vi.spyOn(f.store, 'save').mockRejectedValueOnce(new Error('write uncertain'))
  try {
    f.page(['20'])
    await expect(lane.deliver()).rejects.toThrow('write uncertain')
    const load = vi.spyOn(f.store, 'load').mockRejectedValueOnce(new Error('reload failed'))
    f.page(['30'])
    await expect(lane.deliver()).rejects.toThrow('reload failed')
    expect(f.fetch).toHaveBeenCalledTimes(1)
    expect(f.delivered).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    expect(load).toHaveBeenCalledWith(f.key('P'))
    await lane.deliver()
    expect(await f.store.load(f.key('P'))).toBe('30')
    expect(f.delivered).toHaveBeenCalledTimes(2)
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('pending delivery reconciles a rejected cursor write before saving later completion', async () => {
  vi.useFakeTimers()
  const f = historyFixture()
  const lane = f.makeLane(true, true)
  const save = vi.spyOn(f.store, 'save').mockRejectedValueOnce(new Error('write uncertain'))
  try {
    f.page(['20', '30'])
    await lane.deliver()
    await vi.advanceTimersByTimeAsync(0)
    expect(f.delivered).toHaveBeenCalledTimes(1)
    expect(save).toHaveBeenCalledTimes(1)
    const load = vi.spyOn(f.store, 'load').mockRejectedValueOnce(new Error('reload failed'))
    lane.retryDelivery()
    await vi.advanceTimersByTimeAsync(0)
    expect(load).toHaveBeenCalledWith(f.key('P'))
    expect(save).toHaveBeenCalledTimes(1)
    expect(await f.store.load(f.key('P'))).toBeNull()
    f.page([])
    await lane.deliver()
    expect(await f.store.load(f.key('P'))).toBe('30')
    expect(f.delivered).toHaveBeenCalledTimes(2)
  } finally {
    lane.dispose()
    await f.mux.dispose()
    vi.useRealTimers()
  }
})

test('reset reloads durable coverage after an established save', async () => {
  const f = historyFixture()
  const lane = f.makeLane()
  try {
    f.page(['20'])
    await lane.deliver()
    await f.store.save({ ...f.key('P'), position: '30' })
    const load = vi.spyOn(f.store, 'load')
    f.page([])
    lane.reset()
    await lane.deliver()
    expect(load.mock.calls).toEqual([[f.key('P')]])
    expect(f.fetch.mock.calls.at(-1)?.[0].after).toBe('30')
    expect(f.delivered).toHaveBeenCalledTimes(1)
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('a drained lane drops its coverage once another node is installed', async () => {
  const f = historyFixture()
  const lane = f.makeLane()
  const load = vi.spyOn(f.store, 'load')
  const loads = (nodeID: string) =>
    load.mock.calls.filter(([key]) => key.authority?.nodeID === nodeID).length
  try {
    f.page(['20'])
    await lane.deliver()
    await lane.deliver()
    expect(loads('P')).toBe(1)
    f.setNode('C')
    f.page(['15'])
    await lane.deliver()
    f.setNode('P')
    f.page(['20', '30'])
    await lane.deliver()
    expect(loads('P')).toBe(2)
    expect(f.fetch.mock.calls.at(-1)?.[0].after).toBe('20')
    expect(f.delivered.mock.calls.map(([event]) => event.data)).toEqual([
      { nodeID: 'P', sequenceID: '20' },
      { nodeID: 'C', sequenceID: '15' },
      { nodeID: 'P', sequenceID: '30' },
    ])
    expect(await f.store.load(f.key('P'))).toBe('30')
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('a pruned lane forgets its reported window losses', async () => {
  const f = historyFixture()
  const lane = f.makeLane()
  try {
    await f.store.save({ ...f.key('P'), position: '10' })
    f.page([], { gap: true, head: '10', oldest: '15' })
    await lane.deliver()
    await lane.deliver()
    expect(f.notices).toHaveBeenCalledTimes(1)
    f.setNode('C')
    f.page([])
    await lane.deliver()
    f.setNode('P')
    f.page([], { gap: true, head: '10', oldest: '15' })
    await lane.deliver()
    expect(f.notices).toHaveBeenCalledTimes(2)
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test.each([false, true])(
  'a sealed frame outlives a node change and hub retention with durable=%s',
  async (durable) => {
    const f = historyFixture()
    const lane = f.makeLane(true, durable)
    try {
      f.setFrameEpoch(2)
      f.page(['20'])
      await lane.deliver()
      expect(f.delivered).not.toHaveBeenCalled()
      f.setNode('C')
      f.page([])
      lane.reset()
      await lane.deliver()
      f.setNode('P')
      f.setEpoch(2)
      lane.reset()
      await lane.deliver()
      await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledTimes(1))
      await vi.waitFor(async () => expect(await f.store.load(f.key('P'))).toBe('20'))
    } finally {
      lane.dispose()
      await f.mux.dispose()
    }
  },
)

test.each([false, true])(
  'an uncertain cursor save survives a node change and completes on return with durable=%s',
  async (durable) => {
    const f = historyFixture()
    const lane = f.makeLane(true, durable)
    const save = vi.spyOn(f.store, 'save').mockRejectedValueOnce(new Error('write uncertain'))
    try {
      f.page(['20'])
      await lane.deliver().catch(() => {})
      await vi.waitFor(() => expect(save).toHaveBeenCalledTimes(1))
      f.setNode('C')
      f.page([])
      lane.reset()
      await lane.deliver()
      f.setNode('P')
      lane.reset()
      await lane.deliver()
      expect(await f.store.load(f.key('P'))).toBe('20')
      expect(save).toHaveBeenCalledTimes(2)
      expect(f.delivered).toHaveBeenCalledTimes(1)
      expect(f.opened).toHaveBeenCalledTimes(1)
    } finally {
      lane.dispose()
      await f.mux.dispose()
    }
  },
)

test('a frame opened while the lane resets is not opened again when its node returns', async () => {
  const f = historyFixture()
  const lane = f.makeLane()
  f.delivered.mockImplementationOnce(() => lane.reset())
  try {
    f.page(['20'])
    await lane.deliver()
    expect(await f.store.load(f.key('P'))).toBeNull()
    f.setNode('C')
    f.page([])
    await lane.deliver()
    f.setNode('P')
    f.page(['20'])
    lane.reset()
    await lane.deliver()
    expect(f.opened).toHaveBeenCalledTimes(1)
    expect(f.delivered).toHaveBeenCalledTimes(1)
    expect(await f.store.load(f.key('P'))).toBe('20')
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('a lane without a cursor store keeps its position until a reset', async () => {
  const f = historyFixture()
  f.setStored(false)
  const lane = f.makeLane()
  try {
    f.page(['20'])
    await lane.deliver()
    f.setNode('C')
    f.page([])
    await lane.deliver()
    f.setNode('P')
    await lane.deliver()
    expect(f.fetch.mock.calls.at(-1)?.[0]).toMatchObject({ node: 'P', after: '20' })
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('a record completed after a node change does not block that node when it returns', async () => {
  const f = historyFixture()
  const held = Promise.withResolvers<void>()
  f.delivered.mockImplementationOnce(() => held.promise)
  const lane = f.makeLane(true, true)
  try {
    f.page(['20'])
    await lane.deliver()
    await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledTimes(1))
    f.setNode('C')
    f.page([])
    lane.reset()
    await lane.deliver()
    held.resolve()
    await vi.waitFor(() => expect(f.records()).toEqual([]))
    f.setNode('P')
    f.page(['20', '30'])
    lane.reset()
    await lane.deliver()
    await vi.waitFor(async () => expect(await f.store.load(f.key('P'))).toBe('30'))
    expect(f.delivered.mock.calls.map(([event]) => event.data)).toEqual([
      { nodeID: 'P', sequenceID: '20' },
      { nodeID: 'P', sequenceID: '30' },
    ])
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test('a record still pending when its node returns is delivered once', async () => {
  const f = historyFixture()
  const held = Promise.withResolvers<void>()
  f.delivered.mockImplementationOnce(() => held.promise)
  const lane = f.makeLane(true, true)
  try {
    f.page(['20'])
    await lane.deliver()
    await vi.waitFor(() => expect(f.delivered).toHaveBeenCalledTimes(1))
    f.setNode('C')
    f.page([])
    lane.reset()
    await lane.deliver()
    f.setNode('P')
    f.page(['20'])
    lane.reset()
    await lane.deliver()
    expect(await f.store.load(f.key('P'))).toBeNull()
    held.resolve()
    await vi.waitFor(async () => expect(await f.store.load(f.key('P'))).toBe('20'))
    expect(f.delivered).toHaveBeenCalledTimes(1)
  } finally {
    lane.dispose()
    await f.mux.dispose()
  }
})

test.each(['hub:A', 'hub:B', 'loopback:A'])(
  '%s drain misses other source coverage and saves its exact key',
  async (source) => {
    const f = historyFixture()
    await f.store.save({ ...f.key('P'), source: 'foreign', position: '99' })
    f.setSource(source)
    f.page(['20'])
    const lane = f.makeLane()
    await lane.deliver()
    expect(f.fetch.mock.calls[0]?.[0].after).toBeUndefined()
    expect(await f.store.load({ ...f.key('P'), source })).toBe('20')
    expect(await f.store.load({ ...f.key('P'), source: 'foreign' })).toBe('99')
    lane.dispose()
    await f.mux.dispose()
  },
)

test('restored parent and future child coverage stay independent on two same-DID devices', async () => {
  const { makeMLSPeer } = await import('./fixtures/peer.js')
  const { createMemoryAppOutbox } = await import('./fixtures/outbox.js')
  for (const device of ['phone', 'desktop']) {
    const outbox = createMemoryAppOutbox()
    const future = {
      source: 'loopback:test',
      epoch: 99,
      position: '000000000099',
      stranded: true as const,
    }
    await outbox.putCommitCursor(future)
    const peer = makeMLSPeer({
      hub: new DurableFakeHub(),
      localDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(23),
      options: { epoch: 1, appOutbox: outbox, recovery: { getDelayMs: () => 60_000 } },
    })
    await peer.peer.resync()
    const f = historyFixture()
    await f.store.save({ ...f.key('P'), position: '10' })
    await f.store.save({ ...f.key('C'), position: '15' })
    const lane = f.makeLane()
    f.page(['30'])
    await lane.deliver()
    f.setNode('C')
    f.page(['20'])
    await lane.deliver()
    await lane.deliver()
    expect(f.opened.mock.calls, device).toEqual([['P'], ['C']])
    expect(f.fetch.mock.calls.map(([p]) => p.after)).toEqual(['10', '15', '20'])
    expect(await f.store.load(f.key('P'))).toBe('30')
    expect(await f.store.load(f.key('C'))).toBe('20')
    expect(await outbox.getCommitCursor(), device).toEqual(future)
    await peer.peer.dispose()
    await peer.peer.drained()
    lane.dispose()
    await f.mux.dispose()
  }
})

test.each(['future epoch', 'different authority', 'different source'])(
  '%s commit cursor stays stranded beside two same-DID devices',
  async (variant) => {
    const { makeMLSPeer } = await import('./fixtures/peer.js')
    const { createMemoryAppOutbox } = await import('./fixtures/outbox.js')
    const hub = new DurableFakeHub()
    const peers = []
    const stores = []
    for (const device of ['phone', 'desktop']) {
      const store = createMemoryAppOutbox()
      const cursor = {
        source: variant === 'different source' ? 'hub:other' : 'loopback:test',
        epoch: variant === 'future epoch' ? 99 : 1,
        position: '000000000099',
        ...(variant === 'different authority'
          ? { authority: { audience: 'other', chainID: 'chain', nodeID: 'C' } }
          : {}),
      }
      await store.putCommitCursor(cursor)
      const peer = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: new Uint8Array(32).fill(22),
        options: { epoch: 1, appOutbox: store, recovery: { getDelayMs: () => 60_000 } },
      })
      peers.push(peer)
      stores.push({ store, cursor })
      await peer.peer.resync()
      expect(await store.getCommitCursor(), device).toEqual({ ...cursor, stranded: true })
      expect(peer.mls.epoch()).toBe(1)
    }
    for (const peer of peers) {
      await peer.peer.dispose()
      await peer.peer.drained()
    }
    for (const { store, cursor } of stores)
      expect(await store.getCommitCursor()).toEqual({ ...cursor, stranded: true })
  },
)

test('unanchored production drains omit authority', async () => {
  const hub = new DurableFakeHub()
  const mux = createHubMux({ hub, localDID: 'bob' })
  mux.start()
  const store = createMemoryPeerStores().appCursorStore
  const load = vi.spyOn(store, 'load')
  const fetch = vi
    .spyOn(mux, 'fetchTopic')
    .mockResolvedValue({ messages: [], head: null, oldest: null, gap: false })
  const lane = createAppLane({
    logSource: 'loopback:A',
    mux,
    crypto: createFakeCrypto(),
    localDID: 'bob',
    protocols: { chat: defineGroupProtocol({ posted: { type: 'event', retain: 'log' } }) },
    eventHandlers: new Map(),
    retentionSeconds: 60,
    anchor: () => ({ secret: new Uint8Array(32), epoch: 1 }),
    groupID: () => 'group',
    appCursorStore: store,
  })
  await lane.deliver()
  expect(load.mock.calls[0]?.[0]).toEqual({ source: 'loopback:A', topicID: expect.any(String) })
  expect(fetch.mock.calls[0]?.[0]).not.toHaveProperty('node')
  expect(fetch.mock.calls[0]?.[0]).not.toHaveProperty('requireBound')
  expect(fetch.mock.calls[0]?.[0].after).toBeUndefined()
  lane.dispose()
  await mux.dispose()
})

test('inbox ingress opens without a durable receipt or cursor write', async () => {
  const { makeMLSPeer } = await import('./fixtures/peer.js')
  const hub = new DurableFakeHub()
  const base = createFakeCrypto({ epoch: 1, localDID: 'bob' })
  const unwrap = vi.fn((params: GroupCryptoUnwrapParams) =>
    base.unwrap({
      bytes: params.bytes,
      ...(params.expectedAAD == null ? {} : { expectedAAD: params.expectedAAD }),
    }),
  )
  const { createMemoryAppCursorStore } = await import('./fixtures/app-cursor.js')
  const appCursorStore = createMemoryAppCursorStore()
  const save = vi.spyOn(appCursorStore, 'save')
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(24),
    options: {
      crypto: { ...base, unwrap },
      appCursorStore,
      handlers: { 'chat/echo': (ctx: { param: unknown }) => ctx.param },
    },
  })
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: new Uint8Array(32).fill(24) })
  try {
    const client = await alice.peer.protocol('chat').to('bob')
    expect(await client.request('chat/echo', { param: { text: 'inbox' } })).toEqual({
      text: 'inbox',
    })
    expect(unwrap).toHaveBeenCalled()
    for (const [params] of unwrap.mock.calls) expect(params).not.toHaveProperty('frame')
    expect(save).not.toHaveBeenCalled()
  } finally {
    await alice.peer.dispose()
    await bob.peer.dispose()
    await alice.peer.drained()
    await bob.peer.drained()
  }
})
