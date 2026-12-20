import type { StoredMessage } from '@kumiai/hub-protocol'
import { expect, test, vi } from 'vitest'

import { createSharedHub } from '../src/shared-hub.js'
import type {
  HubChainCapability,
  HubFetchTopicParams,
  HubPublishParams,
  LogHub,
} from '../src/transport.js'
import { FakeHub } from './fixtures/fake-hub.js'

function fixture(options: { inboxCapacity?: number; chain?: HubChainCapability } = {}) {
  let source: ReadableStreamDefaultController<StoredMessage> | undefined
  const ack = vi.fn()
  const close = vi.fn(() => source?.close())
  const upstream: LogHub = {
    info: async () => ({ storeID: 'shared-store' }),
    chain: options.chain,
    subscribe: vi.fn(),
    publish: vi.fn(),
    fetchTopic: vi.fn(async () => ({ messages: [], head: null, oldest: null, gap: false })),
    receive: vi.fn(() => {
      const stream = new ReadableStream<StoredMessage>({
        start: (controller) => {
          source = controller
        },
      })
      return { [Symbol.asyncIterator]: () => stream[Symbol.asyncIterator](), return: close, ack }
    }),
  }
  const shared = createSharedHub({ hub: upstream, ...options })
  let position = 0
  const push = (topicID = 'topic:control') => {
    const message = {
      sequenceID: String(++position).padStart(12, '0'),
      senderDID: 'did:key:sender',
      topicID,
      payload: new Uint8Array([position]),
    }
    source?.enqueue(message)
    return message
  }
  return { ...shared, upstream, ack, close, push, fail: (error: Error) => source?.error(error) }
}

test('forwards the chain capability', () => {
  const chain: HubChainCapability = {
    audience: 'https://hub.example',
    register: vi.fn(),
    bind: vi.fn(),
    prove: vi.fn(),
    info: vi.fn(),
    control: vi.fn(),
  }
  const f = fixture({ chain })
  try {
    expect(f.hub.chain).toBe(chain)
    const view = f.createView()
    expect(view.chain).toBe(chain)
    f.upstream.chain = undefined
    expect(f.hub.chain).toBeUndefined()
    expect(view.chain).toBeUndefined()
    f.upstream.chain = chain
    expect(view.chain).toBe(chain)
  } finally {
    f.dispose()
  }
})

test('forwards new publish and fetch fields (regression guard)', async () => {
  const f = fixture()
  const proof = vi.fn(async () => 'chain-proof')
  const publication: HubPublishParams = {
    senderDID: 'did:key:sender',
    topicID: 'topic:control',
    payload: new Uint8Array([1]),
    transition: {
      rotation: new Uint8Array([2]),
      handover: new Uint8Array([3]),
      delegation: null,
    },
    proof,
  }
  const fetch: HubFetchTopicParams = {
    subscriberDID: 'did:key:member',
    topicID: 'topic:control',
    proof,
    liveHead: true,
    bound: true,
    requireBound: 'C'.repeat(43),
  }
  try {
    for (const hub of [f.hub, f.createView()]) {
      await hub.publish(publication)
      expect(vi.mocked(f.upstream.publish).mock.lastCall?.[0]).toBe(publication)
      await hub.fetchTopic(fetch)
      expect(vi.mocked(f.upstream.fetchTopic).mock.lastCall?.[0]).toBe(fetch)
      await hub.subscribe({
        subscriberDID: 'did:key:member',
        topicID: 'topic:control',
        proof,
        requireBound: 'C'.repeat(43),
      })
      expect(f.upstream.subscribe).toHaveBeenLastCalledWith({
        subscriberDID: 'did:key:member',
        topicID: 'topic:control',
        proof,
        requireBound: 'C'.repeat(43),
      })
    }
    expect(proof).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

test('one receive per DID fans out by topic and waits for all matching acknowledgements', async () => {
  const f = fixture()
  const all = f.hub.receive({ subscriberDID: 'did:key:member' })
  const control = f.hub.receive({ subscriberDID: 'did:key:member', topicID: 'topic:control' })
  const tunnel = f.hub.receive({ subscriberDID: 'did:key:member', topicID: 'topic:tunnel' })
  try {
    const allIterator = all[Symbol.asyncIterator]()
    const controlIterator = control[Symbol.asyncIterator]()
    const tunnelIterator = tunnel[Symbol.asyncIterator]()
    expect(f.upstream.receive).toHaveBeenCalledTimes(1)
    expect(f.upstream.receive).toHaveBeenCalledWith({ subscriberDID: 'did:key:member' })
    const message = f.push()
    expect((await allIterator.next()).value).toEqual(message)
    expect((await controlIterator.next()).value).toEqual(message)
    await all.ack?.(message.sequenceID)
    await all.ack?.(message.sequenceID)
    await tunnel.ack?.(message.sequenceID)
    expect(f.ack).not.toHaveBeenCalled()
    await control.ack?.(message.sequenceID)
    expect(f.ack).toHaveBeenCalledExactlyOnceWith(message.sequenceID)
    const directed = f.push('topic:tunnel')
    expect((await tunnelIterator.next()).value).toEqual(directed)
    expect((await allIterator.next()).value).toEqual(directed)
  } finally {
    f.dispose()
  }
})

test('closing an unread holder never acknowledges its claim or ends another consumer', async () => {
  const f = fixture()
  const first = f.hub.receive({ subscriberDID: 'did:key:member' })
  const second = f.hub.receive({ subscriberDID: 'did:key:member' })
  const iterator = second[Symbol.asyncIterator]()
  try {
    const message = f.push()
    await iterator.next()
    first.return?.()
    await second.ack?.(message.sequenceID)
    expect(f.ack).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
    const next = f.push()
    expect((await iterator.next()).value).toEqual(next)
    await second.ack?.(next.sequenceID)
    expect(f.ack).toHaveBeenCalledExactlyOnceWith(next.sequenceID)
  } finally {
    f.dispose()
  }
})

test('return settles a parked read and the last consumer releases the wire lane', async () => {
  const f = fixture()
  const first = f.hub.receive({ subscriberDID: 'did:key:member' })
  const iterator = first[Symbol.asyncIterator]()
  const read = iterator.next()
  await iterator.return?.()
  expect(await read).toMatchObject({ done: true })
  expect(f.close).toHaveBeenCalledTimes(1)
  const second = f.hub.receive({ subscriberDID: 'did:key:member' })
  const secondRead = second[Symbol.asyncIterator]().next()
  f.dispose()
  expect(await secondRead).toMatchObject({ done: true })
  expect(f.close).toHaveBeenCalledTimes(2)
  expect(() => f.hub.receive({ subscriberDID: 'did:key:member' })).toThrow('disposed')
})

test('a wire failure reaches every consumer', async () => {
  const f = fixture()
  const first = f.hub.receive({ subscriberDID: 'did:key:member' })
  const second = f.hub.receive({ subscriberDID: 'did:key:member' })
  const error = new Error('wire failed')
  const reads = [first, second].map((sub) =>
    expect(sub[Symbol.asyncIterator]().next()).rejects.toBe(error),
  )
  f.fail(error)
  await Promise.all(reads)
  f.dispose()
})

test('an overflowing consumer fails without acknowledging lost frames or stopping its neighbour', async () => {
  const f = fixture({ inboxCapacity: 1 })
  const slow = f.hub.receive({ subscriberDID: 'did:key:member' })
  const fast = f.hub.receive({ subscriberDID: 'did:key:member' })
  const iterator = fast[Symbol.asyncIterator]()
  try {
    const first = f.push()
    await iterator.next()
    await fast.ack?.(first.sequenceID)
    const second = f.push()
    expect((await iterator.next()).value).toEqual(second)
    await expect(slow[Symbol.asyncIterator]().next()).rejects.toThrow('capacity')
    await fast.ack?.(second.sequenceID)
    expect(f.ack).not.toHaveBeenCalled()
    const third = f.push()
    expect((await iterator.next()).value).toEqual(third)
    await fast.ack?.(third.sequenceID)
    expect(f.ack).toHaveBeenCalledExactlyOnceWith(third.sequenceID)
  } finally {
    f.dispose()
  }
})

test('different DIDs keep separate lanes and class methods retain their receiver', async () => {
  const upstream = Object.assign(new FakeHub(), { publishSignal: new AbortController().signal })
  const shared = createSharedHub({ hub: upstream })
  try {
    await shared.hub.subscribe({ subscriberDID: 'did:key:alice', topicID: 'topic:one' })
    await shared.hub.subscribe({ subscriberDID: 'did:key:bob', topicID: 'topic:one' })
    const alice = shared.hub.receive({ subscriberDID: 'did:key:alice' })
    const bob = shared.hub.receive({ subscriberDID: 'did:key:bob' })
    const position = await shared.hub.publish({
      senderDID: 'did:key:alice',
      topicID: 'topic:one',
      payload: new Uint8Array([1]),
    })
    expect((await bob[Symbol.asyncIterator]().next()).value?.sequenceID).toBe(position.sequenceID)
    expect(upstream.subscriberCount('did:key:alice')).toBe(1)
    expect(shared.hub.events).toBe(upstream.events)
    expect(shared.hub.publishSignal).toBe(upstream.publishSignal)
    expect(shared.createView().publishSignal).toBe(upstream.publishSignal)
    alice.return?.()
    expect(upstream.subscriberCount('did:key:alice')).toBe(0)
    expect(upstream.subscriberCount('did:key:bob')).toBe(1)
  } finally {
    shared.dispose()
  }
})

test('a peer view never claims unrelated tunnel traffic and remains live after a burst', async () => {
  const f = fixture({ inboxCapacity: 2 })
  const peerHub = f.createView()
  const peer = peerHub.receive({ subscriberDID: 'did:key:member' })
  await peerHub.subscribe({ subscriberDID: 'did:key:member', topicID: 'topic:control' })
  const tunnel = f.hub.receive({ subscriberDID: 'did:key:member', topicID: 'topic:tunnel' })
  const iterator = tunnel[Symbol.asyncIterator]()
  try {
    for (let index = 0; index < 3; index++) {
      const message = f.push('topic:tunnel')
      expect((await iterator.next()).value).toEqual(message)
      await tunnel.ack?.(message.sequenceID)
    }
    expect(f.ack).toHaveBeenCalledTimes(3)
    const control = f.push()
    expect((await peer[Symbol.asyncIterator]().next()).value).toEqual(control)
  } finally {
    f.dispose()
  }
})

test('a normal wire ending drains queued frames before ending the consumer', async () => {
  const f = fixture()
  const subscription = f.hub.receive({ subscriberDID: 'did:key:member' })
  const message = f.push()
  f.close()
  await new Promise((resolve) => setTimeout(resolve, 0))
  const iterator = subscription[Symbol.asyncIterator]()
  try {
    expect((await iterator.next()).value).toEqual(message)
    await subscription.ack?.(message.sequenceID)
    expect(f.ack).toHaveBeenCalledExactlyOnceWith(message.sequenceID)
    expect(await iterator.next()).toMatchObject({ done: true })
  } finally {
    f.dispose()
  }
})

test('a peer view replays durable backlog that arrives before it subscribes', async () => {
  const f = fixture()
  const view = f.createView()
  const subscription = view.receive({ subscriberDID: 'did:key:member' })
  const first = f.push()
  const second = f.push()
  await new Promise((resolve) => setTimeout(resolve, 0))
  try {
    await view.subscribe({ subscriberDID: 'did:key:member', topicID: 'topic:control' })
    const iterator = subscription[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual(first)
    expect((await iterator.next()).value).toEqual(second)
    await subscription.ack?.(first.sequenceID)
    await subscription.ack?.(second.sequenceID)
    expect(f.ack.mock.calls).toEqual([[first.sequenceID], [second.sequenceID]])
  } finally {
    f.dispose()
  }
})

test('startup copies are bounded and released unacked without ending another consumer', async () => {
  const f = fixture({ inboxCapacity: 2 })
  const view = f.createView()
  const peer = view.receive({ subscriberDID: 'did:key:member' })
  const tunnel = f.hub.receive({ subscriberDID: 'did:key:member', topicID: 'topic:tunnel' })
  try {
    f.push()
    f.push()
    const third = f.push()
    const fourth = f.push()
    const directed = f.push('topic:tunnel')
    expect((await tunnel[Symbol.asyncIterator]().next()).value).toEqual(directed)
    expect(f.ack).not.toHaveBeenCalled()
    await view.subscribe({ subscriberDID: 'did:key:member', topicID: 'topic:control' })
    const iterator = peer[Symbol.asyncIterator]()
    expect((await iterator.next()).value).toEqual(third)
    expect((await iterator.next()).value).toEqual(fourth)
    await peer.ack?.(third.sequenceID)
    await peer.ack?.(fourth.sequenceID)
    expect(f.ack.mock.calls).toEqual([[third.sequenceID], [fourth.sequenceID]])
  } finally {
    f.dispose()
  }
})

test('detached traffic is not kept as startup copies for a later peer', async () => {
  const f = fixture({ inboxCapacity: 2 })
  const view = f.createView()
  const peer = view.receive({ subscriberDID: 'did:key:member' })
  const tunnel = f.hub.receive({ subscriberDID: 'did:key:member', topicID: 'topic:tunnel' })
  try {
    f.push()
    const firstBarrier = f.push('topic:tunnel')
    const tunnelIterator = tunnel[Symbol.asyncIterator]()
    expect((await tunnelIterator.next()).value).toEqual(firstBarrier)
    peer.return?.()
    f.push()
    const secondBarrier = f.push('topic:tunnel')
    expect((await tunnelIterator.next()).value).toEqual(secondBarrier)
    const later = f.createView()
    await later.subscribe({ subscriberDID: 'did:key:member', topicID: 'topic:control' })
    const subscription = later.receive({ subscriberDID: 'did:key:member' })
    const fresh = f.push()
    expect((await subscription[Symbol.asyncIterator]().next()).value).toEqual(fresh)
    expect(f.ack).not.toHaveBeenCalled()
    expect(f.close).not.toHaveBeenCalled()
  } finally {
    f.dispose()
  }
})

test('shared and wire hub views preserve store identity', async () => {
  const f = fixture()
  try {
    const hub = f.upstream
    const view = f.createView()
    expect(await f.hub.info?.()).toEqual(await hub.info?.())
    expect(await view.info?.()).toEqual(await hub.info?.())
  } finally {
    f.dispose()
  }
})

test('shared views inherit one checked store expectation without requiring events', async () => {
  const upstream = new FakeHub()
  const gate = Object.freeze({
    expectedStoreID: 'store',
    ready: vi.fn(async () => {}),
    drained: vi.fn(async () => {}),
  })
  const shared = createSharedHub({
    hub: {
      ...upstream,
      connectionGate: gate,
      publish: upstream.publish.bind(upstream),
      subscribe: upstream.subscribe.bind(upstream),
      receive: upstream.receive.bind(upstream),
    },
    hubStoreID: 'store',
  })
  expect(shared.hub.connectionGate).toBe(gate)
  expect(shared.createView().connectionGate).toBe(gate)
  expect(shared.createView({ hubStoreID: 'store' }).connectionGate).toBe(gate)
  expect(() => shared.createView({ hubStoreID: 'other' })).toThrow('expectation')
  expect(gate.expectedStoreID).toBe('store')
  await shared.createView().connectionGate?.ready()
  expect(gate.ready).toHaveBeenCalledOnce()
  shared.dispose()
})
