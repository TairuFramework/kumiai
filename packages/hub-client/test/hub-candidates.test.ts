import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { ClientTransportOf } from '@enkaku/protocol'
import { decodeMessage } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { defer, sleep } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { HubClient } from '../src/client.js'
import { createHubLike } from '../src/hub-like.js'
import type { HubCandidate } from '../src/hub-like-types.js'
import { startTestRelay } from './support/relay.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

async function fixture() {
  const requests: Array<string> = []
  const subscribedTopics: Array<string> = []
  const wrongRequests: Array<string> = []
  const identity = randomIdentity()
  const good = await startTestRelay({
    signReply: true,
    authorize: (request) => {
      requests.push(request.action)
      if (request.action === 'subscribe') subscribedTopics.push(request.topicID)
      return true
    },
  })
  const wrong = await startTestRelay({
    signReply: true,
    authorize: (request) => {
      wrongRequests.push(request.action)
      return true
    },
  })
  cleanup.push(good.close, wrong.close)
  const candidate = (address: string): HubCandidate => ({
    address,
    createTransport: async () => new ClientTransport<HubProtocol>({ url: address }),
  })
  const chosen: Array<string> = []
  const denied = vi.fn(async () => false)
  let candidates = [candidate(good.url)]
  let lookup: ((signal: AbortSignal) => Promise<Array<HubCandidate>>) | undefined
  let rounds = 0
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await good.store.storeID(),
    backoffBaseMs: 100,
    backoffMaxMs: 100,
    backoffJitter: 0,
    onAccessDenied: denied,
    authenticatedHub: {
      identity,
      getHubDID: () => good.identity.id,
      createTransport: () => {
        throw new Error('Legacy dial must not run')
      },
      candidates: async (signal) => {
        rounds++
        return lookup == null ? candidates : lookup(signal)
      },
      onCandidate: (address) => chosen.push(address),
    },
  })
  cleanup.push(adapter.dispose)
  const sender = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: good.identity.id,
    transport: new ClientTransport<HubProtocol>({ url: good.url }),
  })
  cleanup.push(() => sender.dispose())
  const topicID = 'A'.repeat(43)
  return {
    adapter,
    good,
    wrong,
    requests,
    subscribedTopics,
    wrongRequests,
    denied,
    chosen,
    candidate,
    rounds: () => rounds,
    lookup: (value: (signal: AbortSignal) => Promise<Array<HubCandidate>>) => {
      lookup = value
    },
    set: (value: Array<HubCandidate>) => {
      candidates = value
    },
    subscribe: () => adapter.subscribe({ subscriberDID: identity.id, topicID }),
    publish: () =>
      adapter.publish({ senderDID: identity.id, topicID, payload: new Uint8Array([5]) }),
    deliver: () =>
      new HubClient({ client: sender }).publish({ topicID, payload: new Uint8Array([9]) }),
    receive: () => adapter.receive({ subscriberDID: identity.id, topicID }),
  }
}

for (const failure of ['connection', 'identity', 'silence', 'store', 'late'] as const) {
  test(`candidate ${failure} falls back before pending group work`, async () => {
    const f = await fixture()
    const late = defer<ClientTransportOf<HubProtocol>>()
    let lateSignal: AbortSignal | undefined
    const bad: HubCandidate =
      failure === 'identity'
        ? f.candidate(f.wrong.url)
        : failure === 'store'
          ? f.candidate(f.good.url)
          : {
              address: 'unavailable',
              createTransport: async (signal) => {
                lateSignal = signal
                if (failure === 'connection') throw new Error('offline')
                if (failure === 'late') return late.promise
                return new ClientTransport<HubProtocol>({
                  url: f.good.url,
                  fetch: async (_input, init) => {
                    return new Promise<Response>((_resolve, reject) => {
                      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                        once: true,
                      })
                    })
                  },
                })
              },
            }
    if (failure === 'store') {
      const otherStore = await startTestRelay({
        identity: f.good.identity,
        signReply: true,
        authorize: (request) => {
          f.wrongRequests.push(request.action)
          return true
        },
      })
      cleanup.unshift(otherStore.close)
      bad.address = otherStore.url
      bad.createTransport = async () => new ClientTransport<HubProtocol>({ url: otherStore.url })
    }
    f.set([bad, f.candidate(f.good.url)])
    const subscription = f.subscribe()
    const publishing = f.publish()
    await Promise.all([subscription, publishing])
    expect(f.chosen).toEqual([f.good.url])
    expect(f.denied).not.toHaveBeenCalled()
    expect(f.wrongRequests).toEqual([])
    expect(f.requests).toContain('publish')
    if (failure === 'late') {
      expect(lateSignal?.aborted).toBe(true)
      const transport = new ClientTransport<HubProtocol>({ url: f.wrong.url })
      const dispose = vi.spyOn(transport, 'dispose')
      late.resolve(transport)
      await expect.poll(() => dispose.mock.calls.length, { timeout: 20_000 }).toBe(1)
      expect(f.wrongRequests).toEqual([])
    }
  }, 30_000)
}

test('all mismatched identities deny once with the first address', async () => {
  const f = await fixture()
  f.set([f.candidate(f.wrong.url), f.candidate(`${f.wrong.url}?candidate=2`)])
  await expect(f.publish()).rejects.toBeInstanceOf(Error)
  await expect.poll(() => f.denied.mock.calls.length, { timeout: 20_000 }).toBe(1)
  expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: f.wrong.url })
  expect(f.wrongRequests).toEqual([])
  await expect(f.adapter.reconnect()).rejects.toBeInstanceOf(Error)
}, 30_000)

test('an unsuccessful round backs off and can recover', async () => {
  const f = await fixture()
  f.set([
    {
      address: 'offline',
      createTransport: async () => {
        throw new Error('offline')
      },
    },
  ])
  await expect(f.publish()).rejects.toThrow()
  expect(f.denied).not.toHaveBeenCalled()
  f.set([f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
  await f.publish()
}, 30_000)

for (const phase of ['lookup', 'transport', 'authentication', 'connected', 'backoff'] as const) {
  test(`dispose during candidate ${phase} cancels opening`, async () => {
    const f = await fixture()
    if (phase === 'connected') await f.subscribe()
    const started = defer<void>()
    const held = defer<ClientTransportOf<HubProtocol>>()
    f.set([
      {
        address: 'held',
        createTransport: async () => {
          started.resolve()
          if (phase === 'backoff') throw new Error('offline')
          if (phase === 'authentication')
            return new ClientTransport<HubProtocol>({
              url: f.good.url,
              fetch: async () => {
                return new Promise<Response>(() => {})
              },
            })
          return held.promise
        },
      },
    ])
    if (phase === 'lookup')
      f.lookup(async () => {
        started.resolve()
        return new Promise<Array<HubCandidate>>(() => {})
      })
    const work = (phase === 'connected' ? f.adapter.reconnect() : f.publish()).catch(() => {})
    await started.promise
    if (phase === 'backoff') await work
    await f.adapter.dispose()
    await work
    await expect(f.adapter.reconnect()).rejects.toThrow()
    const transport = new ClientTransport<HubProtocol>({ url: f.wrong.url })
    held.resolve(transport)
    await sleep(0)
    expect(f.wrongRequests).toEqual([])
  }, 30_000)
}

test('overlapping replacements keep subscriptions and receive iterators', async () => {
  const f = await fixture()
  await f.subscribe()
  const inbox = f.receive()[Symbol.asyncIterator]()
  await expect.poll(() => f.requests.includes('receive'), { timeout: 20_000 }).toBe(true)
  await f.deliver()
  expect((await inbox.next()).done).toBe(false)
  const before = f.rounds()
  const first = f.adapter.reconnect()
  const second = f.adapter.reconnect()
  await Promise.all([first, second])
  expect(f.rounds()).toBe(before + 1)
  expect(f.adapter.connected).toBe(true)
  await expect
    .poll(() => f.requests.filter((action) => action === 'receive').length, { timeout: 20_000 })
    .toBe(2)
  await f.deliver()
  expect((await inbox.next()).done).toBe(false)
  expect(f.requests.filter((action) => action === 'subscribe')).toHaveLength(2)
  expect(f.requests.filter((action) => action === 'publish')).toHaveLength(2)
}, 30_000)

test('a healthy connection keeps its pending calls when probed', async () => {
  const f = await fixture()
  await f.subscribe()
  const rounds = f.rounds()
  await Promise.all([f.adapter.info?.(), f.publish()])
  expect(f.rounds()).toBe(rounds)
  expect(f.adapter.connected).toBe(true)
}, 30_000)

for (const stage of ['queued', 'sent', 'completed'] as const) {
  test(`replacement settles a ${stage} publish without replay`, async () => {
    const f = await fixture()
    const started = defer<void>()
    const held = defer<void>()
    let hold = true
    const original = f.candidate(f.good.url)
    f.set([
      {
        ...original,
        createTransport: async () =>
          new ClientTransport<HubProtocol>({
            url: f.good.url,
            fetch: async (input, init) => {
              const message =
                typeof init?.body === 'string'
                  ? decodeMessage<{ payload?: { prc?: string } }>(JSON.parse(init.body))
                  : undefined
              if (stage === 'sent' && hold && message?.payload?.prc === 'hub/v1/publish') {
                const response = await fetch(input, init)
                started.resolve()
                await held.promise
                return response
              }
              return fetch(input, init)
            },
          }),
      },
    ])
    await f.subscribe()
    const payload = new Uint8Array([7])
    const publishing =
      stage === 'queued'
        ? f.adapter.publish({
            senderDID: 'ignored',
            topicID: 'A'.repeat(43),
            payload,
            proof: async () => {
              started.resolve()
              await held.promise
              return 'queued-proof'
            },
          })
        : f.publish()
    const outcome = publishing.then(
      () => 'completed',
      () => 'rejected',
    )
    if (stage === 'completed') await outcome
    else await started.promise
    hold = false
    await f.adapter.reconnect()
    held.resolve()
    expect(await outcome).toBe(stage === 'completed' ? 'completed' : 'rejected')
    expect(f.requests.filter((action) => action === 'publish')).toHaveLength(
      stage === 'queued' ? 0 : 1,
    )
    expect(f.wrongRequests).toEqual([])
  }, 30_000)
}

test('subscription changes during replacement are applied before readiness', async () => {
  const f = await fixture()
  await f.subscribe()
  const held = defer<void>()
  const started = defer<void>()
  f.set([
    {
      address: f.good.url,
      createTransport: async () => {
        started.resolve()
        await held.promise
        return new ClientTransport<HubProtocol>({ url: f.good.url })
      },
    },
  ])
  const replacement = f.adapter.reconnect()
  await started.promise
  await f.adapter.unsubscribe?.({ subscriberDID: 'ignored', topicID: 'A'.repeat(43) })
  await f.adapter.subscribe({ subscriberDID: 'ignored', topicID: 'B'.repeat(43) })
  held.resolve()
  await expect(replacement).resolves.toBe(true)
  expect(f.subscribedTopics).toEqual(['A'.repeat(43), 'B'.repeat(43)])
  await f.publish()
}, 30_000)

test('a dead connection with an open receive lane is replaced and interrupts info', async () => {
  const f = await fixture()
  let dead = false
  const started = defer<void>()
  f.set([
    {
      address: f.good.url,
      createTransport: async () =>
        new ClientTransport<HubProtocol>({
          url: f.good.url,
          fetch: async (input, init) => {
            if (dead) {
              started.resolve()
              return new Promise<Response>(() => {})
            }
            return fetch(input, init)
          },
        }),
    },
  ])
  await f.subscribe()
  dead = true
  const pending = Promise.resolve(f.adapter.info?.()).then(
    () => 'completed',
    () => 'rejected',
  )
  await started.promise
  f.set([f.candidate(f.good.url)])
  await expect(f.adapter.reconnect()).resolves.toBe(true)
  expect(await pending).toBe('rejected')
  await f.publish()
  expect(f.requests.filter((action) => action === 'subscribe')).toHaveLength(2)
}, 30_000)

test('replacement reports its first failed attempt and keeps retrying', async () => {
  const f = await fixture()
  await f.subscribe()
  f.set([
    {
      address: 'offline',
      createTransport: async () => {
        throw new Error('offline')
      },
    },
  ])
  await expect(f.adapter.reconnect()).resolves.toBe(false)
  expect(f.adapter.connected).toBe(false)
  f.set([f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
  await f.publish()
}, 30_000)

test('disposal interrupts replacement when a legacy transport ignores cancellation', async () => {
  const f = await fixture()
  const identity = randomIdentity()
  const started = defer<void>()
  let attempts = 0
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    authenticatedHub: {
      identity,
      getHubDID: () => f.good.identity.id,
      createTransport: async () => {
        if (++attempts > 1) {
          started.resolve()
          return new Promise<ClientTransportOf<HubProtocol>>(() => {})
        }
        return new ClientTransport<HubProtocol>({ url: f.good.url })
      },
    },
  })
  cleanup.push(adapter.dispose)
  await adapter.info?.()
  const replacement = adapter.reconnect()
  const outcome = expect(replacement).rejects.toThrow('disposed')
  await started.promise
  await adapter.dispose()
  await outcome
}, 30_000)

test('replacement joining an opening rejects its terminal refusal', async () => {
  const f = await fixture()
  f.set([
    {
      address: 'offline',
      createTransport: async () => {
        throw new Error('offline')
      },
    },
  ])
  await expect(f.publish()).rejects.toThrow()
  const started = defer<void>()
  const held = defer<void>()
  f.set([
    {
      address: f.wrong.url,
      createTransport: async () => {
        started.resolve()
        await held.promise
        return new ClientTransport<HubProtocol>({ url: f.wrong.url })
      },
    },
  ])
  await started.promise
  const replacement = f.adapter.reconnect()
  const outcome = expect(replacement).rejects.toBeInstanceOf(Error)
  held.resolve()
  await outcome
  expect(f.denied).toHaveBeenCalledTimes(1)
  expect(f.wrongRequests).toEqual([])
}, 30_000)
