import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult, HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { type LogRecord, reset, setup } from '@sozai/log'
import { afterEach, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { createAppLane } from '../src/app-lane.js'
import { FrameEpochError } from '../src/crypto.js'
import type { HubMuxParams } from '../src/hub-mux.js'
import * as hubMux from '../src/hub-mux.js'
import { createOpenOnceInventory, createOpenOncePath } from '../src/open-once.js'
import {
  createRetainedIngress,
  type RetainedIngressEntry,
  retainedIngressFor,
} from '../src/retained-ingress.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { chat } from './fixtures/peer.js'

const cleanups: Array<() => unknown> = []
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()))
})

function message(index = 1): StoredMessage {
  return {
    topicID: 'topic:app',
    sequenceID: String(index).padStart(12, '0'),
    logPosition: String(index + 100).padStart(12, '0'),
    senderDID: 'alice',
    payload: new Uint8Array([index % 256, 42]),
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
function fixture(options: Partial<HubMuxParams> = {}) {
  let next = Promise.withResolvers<IteratorResult<StoredMessage>>()
  const subscription: HubReceiveSubscription = {
    [Symbol.asyncIterator]: () => ({
      next: () => {
        const current = next
        next = Promise.withResolvers<IteratorResult<StoredMessage>>()
        return current.promise
      },
      // Keep the outstanding next controllable after dispose, like an uncancellable wire read.
      return: async () => ({ done: true, value: undefined }),
    }),
    return() {},
  }
  // next() takes the current deferred synchronously on start.
  let pending = next
  const inner = subscription[Symbol.asyncIterator]()
  subscription[Symbol.asyncIterator] = () => ({
    next: () => {
      pending = next
      return inner.next()
    },
    return: inner.return?.bind(inner),
  })
  const base = new FakeHub()
  const hub: LogHub = {
    publish: base.publish.bind(base),
    subscribe: base.subscribe.bind(base),
    unsubscribe: base.unsubscribe.bind(base),
    fetchTopic: base.fetchTopic.bind(base),
    receive: () => subscription,
  }
  const mux = hubMux.createHubMux({
    hub,
    sourceWire: createMemorySourceWire(),
    localDID: 'bob',
    onReceiveEnded: () => {},
    ...options,
  })
  cleanups.push(() => mux.dispose())
  return {
    mux,
    hub,
    push: (value: StoredMessage) => pending.resolve({ done: false, value }),
    end: () => pending.resolve({ done: true, value: undefined }),
    reject: (error: unknown) => pending.reject(error),
  }
}

test('push is observed before networkAllowed gating', async () => {
  let allowed = true
  const f = fixture({ networkAllowed: () => allowed })
  const mux = f.mux
  const observations: Array<unknown> = []
  const delivered: Array<StoredMessage> = []
  mux.observeIngress((value, via) => observations.push([value, via]))
  mux.onInbound('topic:app', (value) => delivered.push(value))
  expect(mux.observing()).toBe(true)
  const health = mux.observationHealth()
  allowed = false
  const pushed = message()
  f.push(pushed)
  await vi.waitFor(() => expect(observations).toEqual([[pushed, 'push']]))
  expect(mux.observationHealth()).toBe(health + 1)
  expect(mux.observing()).toBe(false)
  expect(delivered).toEqual([])
  allowed = true
  mux.resume()
  await vi.waitFor(() => expect(delivered).toEqual([pushed]))
  expect(mux.observing()).toBe(true)
  expect(mux.observationHealth()).toBe(health + 1)
})

test.each(['end', 'reject'] as const)(
  'iterator %s leaves observing false permanently',
  async (end) => {
    let healthAtNotice: number | undefined
    // The fixture's host callback samples health before reportEnded returns.
    const g = fixture({
      onReceiveEnded: () => {
        healthAtNotice = observed.observationHealth()
      },
    })
    const observed = g.mux
    expect(observed.observing()).toBe(true)
    const health = observed.observationHealth()
    if (end === 'end') g.end()
    else g.reject(new Error('wire failed'))
    await vi.waitFor(() => expect(healthAtNotice).toBe(health + 1))
    expect(observed.observing()).toBe(false)
    observed.resume()
    expect(observed.observing()).toBe(false)
  },
)

test.each(['end', 'reject'] as const)(
  'iterator %s bumps health even when disposed',
  async (end) => {
    const f = fixture()
    const mux = f.mux
    const health = mux.observationHealth()
    const disposing = mux.dispose()
    expect(mux.observationHealth()).toBe(health + 1)
    expect(mux.observing()).toBe(false)
    await disposing
    if (end === 'end') f.end()
    else f.reject(new Error('late wire failure'))
    await vi.waitFor(() => expect(mux.observationHealth()).toBe(health + 2))
    expect(mux.observing()).toBe(false)
  },
)

test.each(['opened', 'rejected'] as const)(
  'open-once inventory holds a message until its ingress settles: %s',
  async (outcome) => {
    const held = createOpenOnceInventory()
    const f = fixture()
    const gate = Promise.withResolvers<void>()
    const received = Promise.withResolvers<void>()
    const seen: Array<Uint8Array> = []
    const params = {
      mux: f.mux,
      topicID: 'topic:app',
      inventory: held,
      ingress: (task: () => Promise<void>) => {
        received.resolve()
        return gate.promise.then(task)
      },
      unwrap: (payload: Uint8Array) => ({ payload, senderDID: 'alice', epoch: 1, frameEpoch: 1 }),
      project: (_message: StoredMessage, opened: { payload: Uint8Array }) => opened.payload,
    }
    createOpenOncePath(params)((value) => seen.push(value))
    const pushed = message()
    f.push(pushed)
    await received.promise
    expect(held.entries()).toEqual([
      {
        topicID: 'topic:app',
        bytes: pushed.payload,
        logPosition: '000000000101',
      },
    ])
    if (outcome === 'opened') gate.resolve()
    else gate.reject(new Error('open refused'))
    await vi.waitFor(() => expect(held.entries()).toEqual([]))
    expect(seen).toEqual(outcome === 'opened' ? [pushed.payload] : [])
  },
)

test('fetch fulfilment is observed even after the caller aborts', async () => {
  const response = Promise.withResolvers<HubFetchTopicResult>()
  const started = Promise.withResolvers<void>()
  const base = fixture()
  const f = fixture({
    hub: {
      ...base.hub,
      fetchTopic: () => {
        started.resolve()
        return response.promise
      },
    },
  })
  const mux = f.mux
  const seen: Array<unknown> = []
  mux.observeIngress((value, via) => seen.push([value, via]))
  const controller = new AbortController()
  const request = mux.fetchTopic({ topicID: 'topic:app', signal: controller.signal })
  await started.promise
  controller.abort(new Error('caller cancelled'))
  await expect(request).rejects.toThrow('caller cancelled')
  const messages = [message(1), message(2)]
  response.resolve(page(messages))
  await vi.waitFor(() => expect(seen).toEqual(messages.map((value) => [value, 'fetch'])))
})

test('oversized fetch is observed in full', async () => {
  const messages = Array.from({ length: 150 }, (_, index) => message(index + 1))
  const base = fixture()
  const f = fixture({ hub: { ...base.hub, fetchTopic: async () => page(messages) } })
  const mux = f.mux
  const seen: Array<StoredMessage> = []
  mux.observeIngress((value) => seen.push(value))
  const result = await mux.fetchTopic({ topicID: 'topic:app', limit: 100 })
  expect(seen).toEqual(messages)
  expect(result.messages).toHaveLength(100)
})

test('observer throw latches observing false, bumps health, and still delivers the message to its listeners', async () => {
  const f = fixture()
  const mux = f.mux
  const delivered: Array<StoredMessage> = []
  const seen: Array<StoredMessage> = []
  const stop = mux.observeIngress(() => {
    throw new Error('observer failed')
  })
  mux.observeIngress((value) => seen.push(value))
  mux.onInbound('topic:app', (value) => delivered.push(value))
  const health = mux.observationHealth()
  f.push(message(1))
  await vi.waitFor(() => expect(delivered).toEqual([message(1)]))
  expect(seen).toEqual([message(1)])
  expect(mux.observationHealth()).toBe(health + 1)
  expect(mux.observing()).toBe(false)
  stop()
  f.push(message(2))
  await vi.waitFor(() => expect(delivered).toEqual([message(1), message(2)]))
  mux.resume()
  expect(mux.observing()).toBe(false)
  expect(mux.observationHealth()).toBe(health + 1)
})

test.each(['cancelled', 'oversized'] as const)(
  'observer throw on a %s fetch retains raw bytes before discard',
  async (kind) => {
    const holder = createRetainedIngress()
    const response = Promise.withResolvers<HubFetchTopicResult>()
    const started = Promise.withResolvers<void>()
    const base = fixture()
    const params = {
      hub: {
        ...base.hub,
        fetchTopic: () => {
          started.resolve()
          return response.promise
        },
      },
      retainedIngress: holder,
    }
    const f = fixture(params)
    const mux = f.mux
    const messages = Array.from({ length: 150 }, (_, index) => message(index + 1))
    // Fetch sequenceIDs are log positions, including when optional logPosition is absent.
    for (const value of messages) delete value.logPosition
    mux.observeIngress(() => {
      throw new Error('observer failed')
    })
    const controller = new AbortController()
    const request = mux.fetchTopic({ topicID: 'topic:app', limit: 100, signal: controller.signal })
    await started.promise
    if (kind === 'cancelled') {
      controller.abort(new Error('caller cancelled'))
      await expect(request).rejects.toThrow('caller cancelled')
      await mux.dispose()
    }
    response.resolve(page(messages))
    if (kind === 'oversized') expect((await request).messages).toHaveLength(100)
    await vi.waitFor(() =>
      expect(holder.entries()).toEqual(
        messages.map((value) => ({
          topicID: value.topicID,
          logPosition: value.sequenceID,
          bytes: value.payload,
        })),
      ),
    )
    expect(holder.bytes()).toBe(300)
    expect(holder.budget.bytes()).toBe(300)
    expect(holder.version()).toBe(150)
    expect(mux.observing()).toBe(false)
  },
)

test('a redelivered message is retained once', async () => {
  const holder = createRetainedIngress()
  const params = { retainedIngress: holder, onReceiveEnded: () => {} }
  const f = fixture(params)
  const mux = f.mux
  const delivered: Array<StoredMessage> = []
  mux.onInbound('topic:app', (value) => delivered.push(value))
  mux.observeIngress(() => {
    throw new Error('observer failed')
  })
  f.push(message())
  await vi.waitFor(() => expect(delivered).toHaveLength(1))
  f.push(message())
  await vi.waitFor(() => expect(delivered).toHaveLength(2))
  expect(holder.entries()).toEqual([
    {
      topicID: 'topic:app',
      logPosition: '000000000101',
      bytes: new Uint8Array([1, 42]),
    },
  ])
  expect(holder.bytes()).toBe(2)
  expect(holder.budget.bytes()).toBe(2)
  expect(holder.version()).toBe(2)
})

test('unmatched pending appears in inventory', async () => {
  const f = fixture()
  const mux = f.mux
  f.push(message())
  await vi.waitFor(() => expect(mux.unmatchedPending()).toEqual([message()]))
  const snapshot = mux.unmatchedPending()
  snapshot.length = 0
  expect(mux.unmatchedPending()).toEqual([message()])
  const delivered: Array<StoredMessage> = []
  mux.onInbound('topic:app', (value) => delivered.push(value))
  expect(delivered).toEqual([message()])
  expect(mux.unmatchedPending()).toEqual([])
})

test('retained ingress snapshots and synchronously subscribes to late additions', () => {
  const holder = createRetainedIngress()
  const entry = {
    topicID: 'topic:app',
    logPosition: '000000000101',
    bytes: new Uint8Array([1, 42]),
  }
  holder.add(entry)
  const old: Array<RetainedIngressEntry> = []
  const first = holder.subscribe((value) => old.push(value))
  expect(first.entries).toEqual([entry])
  const seen: Array<RetainedIngressEntry> = []
  const second = holder.subscribe((value) => seen.push(value))
  first.unsubscribe()
  holder.add({ ...entry, logPosition: '000000000102' })
  expect(seen).toEqual([{ ...entry, logPosition: '000000000102' }])
  expect(old).toEqual([])
  expect(holder.version()).toBe(2)
  holder.release(entry.topicID, entry.logPosition)
  expect(holder.bytes()).toBe(2)
  expect(holder.budget.bytes()).toBe(2)
  holder.release(entry.topicID, entry.logPosition)
  second.unsubscribe()
  holder.add(entry)
  expect(seen).toHaveLength(1)
  expect(holder.bytes()).toBe(4)
  expect(holder.version()).toBe(3)
})

test('retained ingress shares an owner and isolates different owners', () => {
  const owner = {}
  const holder = retainedIngressFor(owner)
  holder.add({ topicID: 'topic:app', logPosition: '000000000101', bytes: new Uint8Array([1]) })
  expect(retainedIngressFor(owner)).toBe(holder)
  expect(retainedIngressFor(owner).budget).toBe(holder.budget)
  expect(retainedIngressFor({}).entries()).toEqual([])
})

test('held frames snapshots sealed hot-buffer bytes and their segment', async () => {
  const f = fixture()
  const anchor = { epoch: 1, secret: fakeEpochSecret(1, APP_TOPIC_LABEL) }
  const topicID = protocolTopic({ ...anchor, protocol: 'chat' })
  const sender = createFakeCrypto({ epoch: 2, localDID: 'alice' })
  const bytes = await sender.wrap({
    bytes: new Uint8Array([1]),
    aad: encodeAppAAD({ topicID, intent: 'log' }),
  })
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
  const snapshot = lane.heldFrames
  lane.note(
    'chat',
    topicID,
    { ...message(), topicID, payload: bytes },
    new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 }),
  )
  expect(snapshot()).toEqual([
    { protocol: 'chat', topicID, position: '000000000101', bytes, segment: 1 },
  ])
  await lane.deliver()
  expect(snapshot()).toEqual([
    { protocol: 'chat', topicID, position: '000000000101', bytes, segment: 1 },
  ])
  lane.reset()
  expect(snapshot()).toEqual([])
})

test('fetch observation finishes before app capacity is released', async () => {
  const response = Promise.withResolvers<HubFetchTopicResult>()
  const started = Promise.withResolvers<void>()
  const base = fixture()
  const f = fixture({
    hub: {
      ...base.hub,
      fetchTopic: () => {
        started.resolve()
        return response.promise
      },
    },
  })
  const seen: Array<StoredMessage> = []
  const capacitySnapshots: Array<number> = []
  f.mux.observeIngress((value) => seen.push(value))
  f.mux.onAppFetchAvailable(() => capacitySnapshots.push(seen.length))
  const request = f.mux.fetchTopic({
    topicID: 'topic:app',
    limit: 100,
    signal: new AbortController().signal,
  })
  await started.promise
  capacitySnapshots.length = 0
  response.resolve(page(Array.from({ length: 150 }, (_, index) => message(index + 1))))
  await request
  expect(capacitySnapshots).toEqual([150])
})

test.each(['log-position', 'payload'] as const)(
  'observer failure does not retain an invalid %s',
  async (kind) => {
    const records: Array<LogRecord> = []
    setup({
      sinks: { capture: (record) => records.push(record) },
      loggers: [
        { category: ['logtape', 'meta'], lowestLevel: 'error', sinks: [] },
        { category: ['kumiai', 'rpc'], lowestLevel: 'error', sinks: ['capture'] },
      ],
    })
    cleanups.push(() => reset())
    const holder = createRetainedIngress()
    const malformed = message()
    if (kind === 'log-position') malformed.sequenceID = ''
    else malformed.payload = {} as Uint8Array
    const base = fixture()
    const f = fixture({
      retainedIngress: holder,
      hub: {
        ...base.hub,
        fetchTopic: async () => ({ ...page([message()]), messages: [malformed] }),
      },
    })
    f.mux.observeIngress(() => {
      throw new Error('observer failed')
    })
    const result = f.mux.fetchTopic({ topicID: 'topic:app', limit: 1 })
    if (kind === 'log-position') await expect(result).rejects.toThrow()
    else await result
    expect(holder.entries()).toEqual([])
    expect(holder.budget.bytes()).toBe(0)
    expect(records).toHaveLength(1)
    expect(records[0]?.category).toEqual(['kumiai', 'rpc'])
    expect(records[0]?.level).toBe('error')
    expect(records[0]?.message).toContain('invalid retained ingress')
  },
)

test('with an observer page validation still inspects only the limit prefix', async () => {
  const holder = createRetainedIngress()
  const malformed = { ...message(2), sequenceID: '' }
  const base = fixture()
  const f = fixture({
    retainedIngress: holder,
    hub: {
      ...base.hub,
      fetchTopic: async () => ({ ...page([message()]), messages: [message(), malformed] }),
    },
  })
  const seen: Array<StoredMessage> = []
  f.mux.observeIngress((value) => {
    seen.push(value)
    throw new Error('observer failed')
  })
  await expect(f.mux.fetchTopic({ topicID: 'topic:app', limit: 1 })).resolves.toMatchObject({
    messages: [message()],
  })
  expect(seen).toEqual([message(), malformed])
  expect(holder.entries()).toEqual([
    { topicID: 'topic:app', logPosition: '000000000001', bytes: message().payload },
  ])
})

test('budget charge and release do not wake a subscription waiter', async () => {
  let allowed = true
  const holder = createRetainedIngress()
  const subscribed: Array<string> = []
  const base = fixture()
  const f = fixture({
    retainedIngress: holder,
    networkAllowed: () => allowed,
    hub: {
      ...base.hub,
      subscribe: ({ topicID }) => {
        subscribed.push(topicID)
      },
      fetchTopic: async () => page([]),
    },
  })
  allowed = false
  const hold = f.mux.subscribeMailbox('topic:public', { retention: 10 })
  // Only resume() admits this parked subscription, even if policy changes in the meantime.
  allowed = true
  holder.budget.charge(1)
  holder.budget.release(1)
  await f.mux.fetchTopic({ topicID: 'topic:other' })
  expect(subscribed).toEqual([])
  f.mux.resume()
  await hold.ready
  expect(subscribed).toEqual(['topic:public'])
  await hold.release()
})
