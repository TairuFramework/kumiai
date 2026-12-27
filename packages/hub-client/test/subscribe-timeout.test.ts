import { setImmediate } from 'node:timers/promises'
import { Client, RequestError, RequestTimeoutError } from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { defer, sleep } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { HubProtocolError } from '../src/errors.js'
import { createHubLike, type HubLikeEvent } from '../src/hub-like.js'

const subscriberDID = 'did:test:device'
const timeoutMs = 1000
const backoffMs = 100
const cleanup: Array<() => Promise<unknown>> = []
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
})
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
  vi.useRealTimers()
})

const topicOf = (name: string) => name.padEnd(43, 'A')
const first = topicOf('first')
const second = topicOf('second')

async function settle() {
  for (let i = 0; i < 20; i++) await setImmediate()
}
async function advance(ms: number) {
  await settle()
  await vi.advanceTimersByTimeAsync(ms)
  await settle()
}

function fixture({ requestTimeoutMs = timeoutMs }: { requestTimeoutMs?: number } = {}) {
  const held = new Set<string>()
  const refused = new Set<string>()
  const unauthenticated = new Set<string>()
  const wrong = new Set<string>()
  const sent: Array<string> = []
  const open = new Map<string, number>()
  const events: Array<HubLikeEvent['type']> = []
  const unanswered: Array<() => Promise<void>> = []
  let connections = 0
  let mostOpen = 0
  let generation = 0
  const createClient = () => {
    connections++
    const wire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    cleanup.push(() => wire.dispose())
    void (async () => {
      for (;;) {
        const payload = (await wire.server.read()).value?.payload
        if (payload == null) return
        if (payload.typ !== 'request') continue
        if (payload.prc === 'hub/v1/unsubscribe') {
          await wire.server.write(
            createUnsignedToken({
              payload: { typ: 'result', rid: payload.rid, val: { unsubscribed: true } },
            }),
          )
          continue
        }
        if (payload.prc !== 'hub/v1/subscribe') continue
        const { topicID } = payload.prm
        const answer = () =>
          wire.server.write(
            createUnsignedToken({
              payload:
                refused.has(topicID) || unauthenticated.has(topicID)
                  ? {
                      ...(refused.has(topicID)
                        ? EnkakuErrors.params('HANDLER_FAILED')
                        : HTTPTransportErrors.params('HTTP_DENIED')),
                      typ: 'error' as const,
                      rid: payload.rid,
                      msg: 'failed',
                    }
                  : {
                      typ: 'result' as const,
                      rid: payload.rid,
                      val: wrong.has(topicID)
                        ? JSON.parse('{"subscribed":true,"generation":[]}')
                        : { subscribed: true, generation: String(++generation) },
                    },
            }),
          )
        if (held.has(topicID)) unanswered.push(answer)
        else await answer()
      }
    })().catch(() => {})
    const client = new Client<HubProtocol>({ transport: wire.client, requestTimeoutMs })
    const request = client.request.bind(client)
    vi.spyOn(client, 'request').mockImplementation(((
      procedure: 'hub/v1/subscribe',
      config: { param: { topicID: string } },
    ) => {
      const result = request(procedure, config)
      if (procedure !== 'hub/v1/subscribe') return result
      const { topicID } = config.param
      sent.push(topicID)
      open.set(topicID, (open.get(topicID) ?? 0) + 1)
      mostOpen = Math.max(mostOpen, open.get(topicID) ?? 0)
      const close = () => {
        open.set(topicID, (open.get(topicID) ?? 0) - 1)
      }
      void result.then(close, close)
      return result
    }) as typeof client.request)
    return client
  }
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: subscriberDID,
    createClient,
    pacer: { acquire: async () => {} },
    backoffBaseMs: backoffMs,
    backoffMaxMs: backoffMs,
    backoffJitter: 0,
  })
  adapter.events?.on('status', ({ type }) => {
    events.push(type)
  })
  cleanup.push(() => adapter.dispose())
  const timedOut = async (topicID: string, ownerSignal?: AbortSignal) => {
    const outcome = expect(
      adapter.subscribe({ subscriberDID, topicID, ownerSignal }),
    ).rejects.toBeInstanceOf(RequestTimeoutError)
    await advance(timeoutMs)
    await outcome
  }
  return {
    adapter,
    events,
    held,
    refused,
    unauthenticated,
    wrong,
    timedOut,
    answerHeld: async () => {
      for (const answer of unanswered.splice(0)) await answer()
      await settle()
    },
    count: (topicID: string) => sent.filter((sentID) => sentID === topicID).length,
    connections: () => connections,
    mostOpen: () => mostOpen,
  }
}

async function secondTimedOut(ownerSignal?: AbortSignal) {
  const f = fixture()
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.held.add(second)
  await f.timedOut(second, ownerSignal)
  expect(f.adapter.connected).toBe(true)
  expect(f.count(second)).toBe(1)
  return f
}

test('an opening without any subscribe answer fails and reconnects with backoff', async () => {
  const f = fixture()
  for (const topicID of [first, second]) await f.adapter.subscribe({ subscriberDID, topicID })
  f.held.add(first).add(second)
  const reconnecting = f.adapter.reconnect()
  await advance(timeoutMs)
  await expect(reconnecting).resolves.toBe(false)
  expect(f.adapter.connected).toBe(false)
  expect(f.connections()).toBe(2)
  await advance(backoffMs - 1)
  expect(f.connections()).toBe(2)
  await advance(1)
  expect(f.connections()).toBe(3)
  f.held.clear()
  await advance(timeoutMs)
  expect(f.adapter.connected).toBe(false)
  await advance(backoffMs)
  expect(f.connections()).toBe(4)
  expect(f.adapter.connected).toBe(true)
  expect(f.events.filter((type) => type === 'connected')).toHaveLength(2)
  expect(f.mostOpen()).toBe(1)
})

test('an error reply of the hub keeps the opening while the other topic is retried', async () => {
  const f = fixture()
  for (const topicID of [first, second]) await f.adapter.subscribe({ subscriberDID, topicID })
  f.refused.add(first)
  f.held.add(second)
  const reconnecting = f.adapter.reconnect()
  await advance(timeoutMs)
  await expect(reconnecting).resolves.toBe(true)
  f.refused.clear()
  f.held.clear()
  await advance(backoffMs)
  expect([f.count(first), f.count(second)]).toEqual([3, 3])
  await advance(10 * timeoutMs)
  expect([f.count(first), f.count(second)]).toEqual([3, 3])
  expect(f.connections()).toBe(2)
})

test('a subscribe that timed out is retried on the live connection until the hub answers', async () => {
  const f = await secondTimedOut()
  await advance(backoffMs - 1)
  expect(f.count(second)).toBe(1)
  await advance(1)
  expect(f.count(second)).toBe(2)
  await advance(timeoutMs)
  f.held.clear()
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(3)
  expect(f.count(first)).toBe(1)
  expect(f.connections()).toBe(1)
  expect(f.mostOpen()).toBe(1)
})

test('a subscribe with a wrong reply is retried with backoff until its reply is right', async () => {
  const f = fixture()
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.wrong.add(second)
  await expect(f.adapter.subscribe({ subscriberDID, topicID: second })).rejects.toBeInstanceOf(
    HubProtocolError,
  )
  await advance(backoffMs - 1)
  expect(f.count(second)).toBe(1)
  await advance(1)
  expect(f.count(second)).toBe(2)
  await advance(3 * backoffMs)
  expect(f.count(second)).toBe(5)
  f.wrong.clear()
  await advance(backoffMs)
  expect(f.count(second)).toBe(6)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(6)
  expect(f.count(first)).toBe(1)
  expect(f.connections()).toBe(1)
})

test('a wrong reply in retryNow is retried until the reply is right', async () => {
  const f = fixture()
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.unauthenticated.add(second)
  await expect(f.adapter.subscribe({ subscriberDID, topicID: second })).rejects.toMatchObject({
    reason: 'HTTP_DENIED',
  })
  f.unauthenticated.clear()
  f.wrong.add(second)
  await f.adapter.retryNow()
  expect(f.count(second)).toBe(2)
  f.wrong.clear()
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(3)
})

test('a subscribe with an owner is left to its owner after a wrong reply', async () => {
  const f = fixture()
  f.wrong.add(second)
  const ownerSignal = new AbortController().signal
  await expect(
    f.adapter.subscribe({ subscriberDID, topicID: second, ownerSignal }),
  ).rejects.toBeInstanceOf(HubProtocolError)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(1)
})

test('retryNow retries a subscribe that timed out and ends its backoff', async () => {
  const f = await secondTimedOut()
  f.held.clear()
  await expect(f.adapter.retryNow()).resolves.toBe(true)
  expect(f.count(second)).toBe(2)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(2)
})

test('retryNow shares the retry that is already open', async () => {
  const f = await secondTimedOut()
  await advance(backoffMs)
  expect(f.count(second)).toBe(2)
  const retries = Promise.all([f.adapter.retryNow(), f.adapter.retryNow()])
  await advance(timeoutMs)
  await retries
  expect(f.count(second)).toBe(2)
  f.held.clear()
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  expect(f.mostOpen()).toBe(1)
})

test.each([
  { name: 'without an owner', owned: false, silent: 24, total: 25 },
  { name: 'with an owner', owned: true, silent: 5, total: 5 },
])(
  'a caller $name that retries itself never has two requests open',
  async ({ owned, silent, total }) => {
    const f = fixture()
    const owner = new AbortController()
    await f.adapter.subscribe({ subscriberDID, topicID: first })
    f.held.add(second)
    const caller = (async () => {
      for (const delay of [100, 500, 2000, 10_000, 0]) {
        await expect(
          f.adapter.subscribe({
            subscriberDID,
            topicID: second,
            ...(owned ? { ownerSignal: owner.signal } : {}),
          }),
        ).rejects.toBeInstanceOf(RequestTimeoutError)
        await sleep(delay)
      }
    })()
    for (let elapsed = 0; elapsed < 25_000; elapsed += 50) await advance(50)
    await caller
    expect(f.count(second)).toBe(silent)
    f.held.clear()
    for (let elapsed = 0; elapsed < 5000; elapsed += 50) await advance(50)
    expect(f.count(second)).toBe(total)
    expect(f.mostOpen()).toBe(1)
    expect(f.connections()).toBe(1)
  },
)

test('a retry that the caller overtakes sends nothing more', async () => {
  const f = await secondTimedOut()
  f.held.clear()
  await f.adapter.subscribe({ subscriberDID, topicID: second })
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(2)
})

test('retryNow ends the retry of an answered topic while another one is still open', async () => {
  const f = fixture()
  const third = topicOf('third')
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.held.add(second).add(third)
  const outcomes = [second, third].map((topicID) =>
    expect(f.adapter.subscribe({ subscriberDID, topicID })).rejects.toBeInstanceOf(
      RequestTimeoutError,
    ),
  )
  await advance(timeoutMs)
  await Promise.all(outcomes)
  f.held.delete(second)
  const retrying = f.adapter.retryNow()
  await advance(timeoutMs)
  await retrying
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(2)
  expect(f.mostOpen()).toBe(1)
})

test('a retry that comes due waits while the caller has a request open', async () => {
  const f = await secondTimedOut()
  const subscribing = f.adapter.subscribe({ subscriberDID, topicID: second })
  await advance(3 * backoffMs)
  const retrying = f.adapter.retryNow()
  await advance(backoffMs)
  expect(f.count(second)).toBe(2)
  await f.answerHeld()
  await retrying
  await subscribing
  f.held.clear()
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(2)
})

test('repeated timeouts of one topic share one series of retries', async () => {
  const f = await secondTimedOut()
  await f.timedOut(second)
  await advance(2 * (backoffMs + timeoutMs))
  const retries = f.count(second) - 2
  expect(retries).toBeGreaterThan(1)
  await f.answerHeld()
  expect(f.events.filter((type) => type === 'subscriptionFailed')).toHaveLength(retries - 1)
})

test('a timeout of one owner does not retry the subscription of another', async () => {
  const f = fixture()
  const subscribe = () =>
    f.adapter.subscribe({
      subscriberDID,
      topicID: second,
      ownerSignal: new AbortController().signal,
    })
  await subscribe()
  f.held.add(second)
  const outcome = expect(subscribe()).rejects.toBeInstanceOf(RequestTimeoutError)
  await advance(timeoutMs)
  await outcome
  await advance(10 * timeoutMs)
  await expect(f.adapter.retryNow()).resolves.toBe(true)
  expect(f.count(second)).toBe(2)
})

test.each(['unsubscribe', 'dispose'] as const)(
  'a subscribe that timed out is not retried after %s',
  async (method) => {
    const f = await secondTimedOut()
    f.held.clear()
    if (method === 'dispose') await f.adapter.dispose()
    else await f.adapter.unsubscribe?.({ subscriberDID, topicID: second })
    const count = f.count(second)
    await advance(10 * timeoutMs)
    expect(f.count(second)).toBe(count)
  },
)

test.each([false, true])(
  'a subscribe with an owner is left to its owner after a timeout (aborted: %s)',
  async (aborted) => {
    const owner = new AbortController()
    const f = await secondTimedOut(owner.signal)
    if (aborted) owner.abort()
    await expect(f.adapter.retryNow()).resolves.toBe(true)
    await advance(10 * timeoutMs)
    expect(f.count(second)).toBe(1)
  },
)

test('a retained topic is not retried once its owner has gone', async () => {
  const f = fixture()
  const owner = new AbortController()
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  await f.adapter.subscribe({ subscriberDID, topicID: second, ownerSignal: owner.signal })
  f.held.add(second)
  const reconnecting = f.adapter.reconnect()
  await advance(timeoutMs)
  await expect(reconnecting).resolves.toBe(true)
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  owner.abort()
  await advance(10 * timeoutMs)
  await expect(f.adapter.retryNow()).resolves.toBe(true)
  expect(f.count(second)).toBe(3)
})

test('without a time limit a subscribe waits for its answer', async () => {
  const f = fixture({ requestTimeoutMs: 0 })
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.held.add(second)
  const settled = vi.fn()
  void Promise.resolve(f.adapter.subscribe({ subscriberDID, topicID: second })).then(
    settled,
    settled,
  )
  await advance(100 * timeoutMs)
  expect(settled).not.toHaveBeenCalled()
  expect(f.count(second)).toBe(1)
})

test('a topic that times out in retryNow is retried until the hub answers', async () => {
  const f = fixture()
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  f.unauthenticated.add(second)
  await expect(f.adapter.subscribe({ subscriberDID, topicID: second })).rejects.toMatchObject({
    reason: 'HTTP_DENIED',
  })
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(1)
  f.unauthenticated.clear()
  f.held.add(second)
  const retrying = f.adapter.retryNow()
  await advance(timeoutMs)
  await retrying
  expect(f.count(second)).toBe(2)
  f.held.clear()
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(3)
})

async function slowProofBesideAnswered(retryNow: boolean) {
  const f = fixture()
  const third = topicOf('third')
  const proof = defer<string>()
  let proofs = 0
  await f.adapter.subscribe({ subscriberDID, topicID: first })
  await f.adapter.subscribe({ subscriberDID, topicID: second })
  await f.adapter.subscribe({
    subscriberDID,
    topicID: third,
    proof: async () => (++proofs > 2 ? await proof.promise : 'proof'),
  })
  f.held.add(second).add(third)
  const reconnecting = f.adapter.reconnect()
  await advance(timeoutMs)
  await expect(reconnecting).resolves.toBe(true)
  f.held.clear()
  const retrying = retryNow ? f.adapter.retryNow() : undefined
  await advance(backoffMs)
  expect([f.count(second), f.count(third), proofs]).toEqual([3, 2, 3])
  return {
    f,
    release: async () => {
      proof.resolve('proof')
      await advance(0)
      await retrying
    },
  }
}

test.each([false, true])(
  'a new timeout is repaired while another topic is slow (retryNow: %s)',
  async (retryNow) => {
    const { f, release } = await slowProofBesideAnswered(retryNow)
    await f.adapter.unsubscribe?.({ subscriberDID, topicID: second })
    f.held.add(second)
    await f.timedOut(second)
    expect(f.count(second)).toBe(4)
    f.held.clear()
    await advance(backoffMs)
    expect(f.count(second)).toBe(5)
    await release()
    await advance(10 * timeoutMs)
    expect(f.count(second)).toBe(5)
    expect(f.mostOpen()).toBe(1)
  },
)

test.each([false, true])(
  'a slow topic does not delete a newer timeout of another one (retryNow: %s)',
  async (retryNow) => {
    const { f, release } = await slowProofBesideAnswered(retryNow)
    await f.adapter.unsubscribe?.({ subscriberDID, topicID: second })
    f.held.add(second)
    await f.timedOut(second)
    await release()
    f.held.clear()
    await expect(f.adapter.retryNow()).resolves.toBe(true)
    expect(f.count(second)).toBe(5)
    await advance(10 * timeoutMs)
    expect(f.count(second)).toBe(5)
  },
)

test('a temporary refusal does not stop the retries of a subscribe that timed out', async () => {
  const f = await secondTimedOut()
  f.held.clear()
  f.refused.add(second)
  await advance(backoffMs)
  await advance(backoffMs)
  expect(f.count(second)).toBe(3)
  f.refused.clear()
  await advance(backoffMs)
  await advance(10 * timeoutMs)
  expect(f.count(second)).toBe(4)
})

test('a refused subscribe is not retried on its own', async () => {
  const f = fixture()
  f.refused.add(first)
  await expect(f.adapter.subscribe({ subscriberDID, topicID: first })).rejects.toBeInstanceOf(
    RequestError,
  )
  await advance(10 * timeoutMs)
  expect(f.count(first)).toBe(1)
})
