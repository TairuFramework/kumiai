import type { LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { createHubMux } from '../src/hub-mux.js'

const tick = (ms = 10) => new Promise((r) => setTimeout(r, ms))

function controllableReceiveHub(
  gate: Promise<unknown> = Promise.resolve(),
  returnThrows?: unknown,
): {
  hub: LogHub
  returnCalls: () => number
} {
  gate.catch(() => {})
  const fake = new FakeHub()
  let returnCalls = 0
  const hub: LogHub = {
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      fake.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => fake.unsubscribe({ subscriberDID, topicID }),
    publish: (params) => fake.publish(params),
    fetchTopic: (params) => fake.fetchTopic(params),
    receive: ({ subscriberDID }) => {
      const inner = fake.receive({ subscriberDID })
      const iterator = inner[Symbol.asyncIterator]()
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => iterator.next(),
          return: () => {
            returnCalls++
            if (returnThrows !== undefined) throw returnThrows
            return (async () => {
              await gate
              return iterator.return ? iterator.return() : { done: true as const, value: undefined }
            })()
          },
        }),
        ack: inner.ack?.bind(inner),
      }
    },
  }
  return { hub, returnCalls: () => returnCalls }
}

describe('createHubMux dispose', () => {
  test('resolves without awaiting the receive-iterator close (never deadlocks on a parked return)', async () => {
    const neverSettles = new Promise<void>(() => {})
    const { hub, returnCalls } = controllableReceiveHub(neverSettles)
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()

    let settled = false
    const disposal = mux.dispose().then(() => {
      settled = true
    })

    await tick()
    expect(settled).toBe(true)
    await disposal
    expect(returnCalls()).toBe(1)
  })

  test('concurrent callers share one disposal', async () => {
    const { hub, returnCalls } = controllableReceiveHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()

    const first = mux.dispose()
    const second = mux.dispose()
    expect(second).toBe(first)

    await Promise.all([first, second])
    expect(returnCalls()).toBe(1)
  })

  test('concurrent callers observe the same rejection', async () => {
    const error = new Error('drain close failed')
    const { hub } = controllableReceiveHub(Promise.resolve(), error)
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()

    const first = mux.dispose()
    const second = mux.dispose()
    expect(second).toBe(first)

    await expect(first).rejects.toBe(error)
    await expect(second).rejects.toBe(error)
  })
})

test('disposal cancels the receive subscription before closing its parked iterator', async () => {
  const base = new FakeHub()
  const closed = Promise.withResolvers<void>()
  const nextSettled = Promise.withResolvers<void>()
  const calls: Array<string> = []
  const mux = createHubMux({
    localDID: 'bob',
    hub: {
      subscribe: (request) => base.subscribe(request),
      publish: (request) => base.publish(request),
      fetchTopic: (request) => base.fetchTopic(request),
      receive: () => ({
        return: () => {
          calls.push('subscription.return')
          closed.resolve()
        },
        [Symbol.asyncIterator]: () => ({
          next: async () => {
            await closed.promise
            nextSettled.resolve()
            return { done: true, value: undefined }
          },
          return: async () => {
            calls.push('iterator.return')
            await closed.promise
            return { done: true, value: undefined }
          },
        }),
      }),
    },
  })
  mux.start()
  try {
    await mux.dispose()
    expect(calls).toEqual(['subscription.return', 'iterator.return'])
    await nextSettled.promise
  } finally {
    closed.resolve()
  }
})

test('suspendPublishing rejects hub calls still parked in the hub', async () => {
  const base = new FakeHub()
  const reached: Array<string> = []
  const mux = createHubMux({
    localDID: 'bob',
    hub: {
      subscribe: (request) => base.subscribe(request),
      unsubscribe: (request) => base.unsubscribe(request),
      publish: ({ topicID }) => {
        reached.push(topicID)
        return new Promise(() => {})
      },
      fetchTopic: ({ topicID }) => {
        reached.push(topicID)
        return new Promise(() => {})
      },
      receive: (request) => base.receive(request),
    },
  })
  mux.start()
  const parked = {
    broadcast: mux.bus.publish({ topicID: 'topic:bus', payload: new Uint8Array([1]) }),
    directed: mux.mailbox.publish({
      senderDID: 'bob',
      topicID: 'topic:inbox',
      payload: new Uint8Array([2]),
    }),
    log: mux.publish({
      topicID: 'topic:log',
      payload: new Uint8Array([3]),
      retain: 'log',
      publishID: 'p1',
    }),
    fetch: mux.fetchTopic({ topicID: 'topic:fetch' }),
  }
  const outcomes = Object.fromEntries(
    Object.entries(parked).map(([name, call]) => [name, call.catch((error: unknown) => error)]),
  )
  await vi.waitFor(() =>
    expect(reached).toEqual(['topic:bus', 'topic:inbox', 'topic:log', 'topic:fetch']),
  )

  mux.suspendPublishing()
  const pending = new Promise<void>((resolve) => setImmediate(resolve)).then(() => 'pending')

  for (const name of Object.keys(parked)) {
    expect([name, await Promise.race([outcomes[name], pending])]).toEqual([
      name,
      expect.any(PeerDisposedError),
    ])
  }
  await mux.dispose()
})
