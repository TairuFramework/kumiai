import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import type { ClientTransportOf } from '@enkaku/protocol'
import { decodeMessage } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { defer, sleep } from '@sozai/async'
import { hasCategory } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { HubClient } from '../src/client.js'
import { HubClientErrors } from '../src/error-registry.js'
import { HubStoreChangedError } from '../src/errors.js'
import { createHubLike } from '../src/hub-like.js'
import type { HubCandidate } from '../src/hub-like-types.js'
import { startTestRelay } from './support/relay.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

const CANDIDATE_TIMEOUT_MS = 3000

function holdCandidateTimeouts() {
  const startTimer = globalThis.setTimeout
  const expirations: Array<() => void> = []
  vi.spyOn(globalThis, 'setTimeout').mockImplementation((callback, delay, ...args) => {
    if (delay !== CANDIDATE_TIMEOUT_MS) return startTimer(callback, delay, ...args)
    expirations.push(() => callback(...args))
    return startTimer(() => {}, 0)
  })
  return {
    held: () => expirations.length,
    expireFirst: () => {
      const expire = expirations[0]
      if (expire == null) throw new Error('No candidate timeout started')
      expire()
    },
  }
}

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
    const timeouts = holdCandidateTimeouts()
    const stalled = defer<void>()
    let untrustedRequests = f.wrong.requests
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
                if (failure === 'late') {
                  stalled.resolve()
                  return late.promise
                }
                return new ClientTransport<HubProtocol>({
                  url: f.good.url,
                  fetch: async (_input, init) => {
                    return new Promise<Response>((_resolve, reject) => {
                      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), {
                        once: true,
                      })
                      stalled.resolve()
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
      untrustedRequests = otherStore.requests
      bad.address = otherStore.url
      bad.createTransport = async () => new ClientTransport<HubProtocol>({ url: otherStore.url })
    }
    f.set([bad, f.candidate(f.good.url)])
    const subscription = f.subscribe()
    const publishing = f.publish()
    if (failure === 'silence' || failure === 'late') {
      await stalled.promise
      timeouts.expireFirst()
    }
    await Promise.all([subscription, publishing])
    expect(timeouts.held()).toBeGreaterThan(0)
    expect(f.chosen).toEqual([f.good.url])
    expect(f.denied).not.toHaveBeenCalled()
    expect(untrustedRequests).toEqual(
      failure === 'identity' || failure === 'store' ? ['hub/v1/info'] : [],
    )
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
  holdCandidateTimeouts()
  f.set([f.candidate(f.wrong.url), f.candidate(`${f.wrong.url}?candidate=2`)])
  await expect(f.publish()).rejects.toBeInstanceOf(Error)
  await expect.poll(() => f.denied.mock.calls.length, { timeout: 20_000 }).toBe(1)
  expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: f.wrong.url })
  expect(f.wrong.requests).toEqual(['hub/v1/info', 'hub/v1/info'])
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
  holdCandidateTimeouts()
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
  expect(f.wrong.requests).toEqual(['hub/v1/info'])
}, 30_000)

test('reconnect before first open connects and after disposal rejects', async () => {
  const f = await fixture()
  await expect(f.adapter.reconnect()).resolves.toBe(true)
  await f.publish()
  await f.adapter.dispose()
  await expect(f.adapter.reconnect()).rejects.toThrow('disposed')
}, 30_000)

test('replacement does not wait for an old close and disposal bounds that close', async () => {
  const f = await fixture()
  await f.subscribe()
  const held = defer<void>()
  const original = Client.prototype.dispose
  const close = vi.spyOn(Client.prototype, 'dispose').mockImplementationOnce(async function (
    this: Client<HubProtocol>,
  ) {
    await original.call(this)
    await held.promise
  })
  try {
    await expect(
      Promise.race([f.adapter.reconnect(), sleep(1000).then(() => 'blocked')]),
    ).resolves.toBe(true)
    const started = Date.now()
    await f.adapter.dispose()
    expect(Date.now() - started).toBeGreaterThanOrEqual(4900)
    expect(Date.now() - started).toBeLessThan(8000)
  } finally {
    held.resolve()
    close.mockRestore()
  }
}, 30_000)

test('candidate discovery stops after five seconds and backs off', async () => {
  const f = await fixture()
  let signal: AbortSignal | undefined
  f.lookup(async (value) => {
    signal = value
    return new Promise<Array<HubCandidate>>(() => {})
  })
  const started = Date.now()
  await expect(f.publish()).rejects.toSatisfy((error) =>
    HubClientErrors.isDirect(error, 'HUB_OPEN_TIMEOUT'),
  )
  expect(Date.now() - started).toBeLessThan(8000)
  expect(signal?.aborted).toBe(true)
  f.lookup(async () => [f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
}, 30_000)

test('reconnect aborts a dial in the loop and starts exactly one new attempt', async () => {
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
  let signal: AbortSignal | undefined
  f.set([
    {
      address: 'held',
      createTransport: async (value) => {
        signal = value
        started.resolve()
        return new Promise<ClientTransportOf<HubProtocol>>(() => {})
      },
    },
  ])
  await started.promise
  const before = f.rounds()
  f.set([f.candidate(f.good.url)])
  const first = f.adapter.reconnect()
  const second = f.adapter.reconnect()
  await sleep(50)
  expect(signal?.aborted).toBe(true)
  await expect(first).resolves.toBe(true)
  await expect(second).resolves.toBe(true)
  expect(f.rounds()).toBe(before + 1)
}, 30_000)

for (const mixed of [false, true]) {
  test(`another store is terminal after unsuccessful candidates with offline=${mixed}`, async () => {
    const f = await fixture()
    holdCandidateTimeouts()
    const other = await startTestRelay({ identity: f.good.identity, signReply: true })
    cleanup.unshift(other.close)
    f.set([
      f.candidate(other.url),
      ...(mixed
        ? [
            {
              address: 'offline',
              createTransport: async () => {
                throw new Error('offline')
              },
            },
          ]
        : []),
    ])
    await expect(f.publish()).rejects.toBeInstanceOf(HubStoreChangedError)
    await expect(f.adapter.reconnect()).rejects.toBeInstanceOf(HubStoreChangedError)
    expect(f.denied).not.toHaveBeenCalled()
    expect(other.requests).toEqual(['hub/v1/info'])
  }, 30_000)
}

test('authenticated denial is terminal with the denying address after trying alternatives', async () => {
  const f = await fixture()
  holdCandidateTimeouts()
  const denied = await startTestRelay({
    identity: f.good.identity,
    signReply: true,
    allowedDIDs: [],
  })
  cleanup.unshift(denied.close)
  f.set([
    f.candidate(denied.url),
    {
      address: 'offline',
      createTransport: async () => {
        throw new Error('offline')
      },
    },
  ])
  await expect(f.publish()).rejects.toThrow()
  await expect.poll(() => f.denied.mock.calls.length, { timeout: 20_000 }).toBe(1)
  expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: denied.url })
  await expect(f.adapter.reconnect()).rejects.toThrow()
}, 30_000)

for (const recover of [false, true]) {
  test(`mixed identity and unreachable results report the mismatching address and recover=${recover}`, async () => {
    const f = await fixture()
    holdCandidateTimeouts()
    f.denied.mockResolvedValue(recover)
    f.set([
      {
        address: 'offline',
        createTransport: async () => {
          throw new Error('offline')
        },
      },
      f.candidate(f.wrong.url),
    ])
    await expect(f.publish()).rejects.toThrow()
    await expect.poll(() => f.denied.mock.calls.length, { timeout: 20_000 }).toBe(1)
    expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: f.wrong.url })
    f.set([f.candidate(f.good.url)])
    await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
    await f.publish()
    expect(f.wrong.requests).toEqual(['hub/v1/info'])
  }, 30_000)
}

test('a generic failed round retains every error as its aggregate cause', async () => {
  const f = await fixture()
  const errors = [new Error('first'), new Error('second')]
  f.set(
    errors.map((error) => ({
      address: error.message,
      createTransport: async () => {
        throw error
      },
    })),
  )
  await expect(f.publish()).rejects.toMatchObject({ cause: new AggregateError(errors) })
}, 30_000)

test('a failed probe does not make an unsent publish look sent', async () => {
  const f = await fixture()
  f.set([
    {
      address: 'proxy',
      createTransport: async () =>
        new ClientTransport<HubProtocol>({
          url: f.good.url,
          fetch: async () => new Response(null, { status: 502 }),
        }),
    },
  ])
  const error: unknown = await f.publish().then(
    () => undefined,
    (reason) => reason,
  )
  expect(HubClientErrors.isDirect(error, 'HUB_UNREACHABLE')).toBe(true)
  expect(error).toMatchObject({
    cause: { errors: [{ data: { reason: 'HTTP_OUTCOME_UNKNOWN', status: 502 } }] },
  })
  expect(hasCategory(error, 'unavailable')).toBe(true)
  expect(hasCategory(error, 'outcomeUnknown')).toBe(false)
  expect(f.requests).toEqual([])
}, 30_000)

test('a publish waiting on a replaced opening rejects as not sent', async () => {
  const f = await fixture()
  const dialling = defer<void>()
  f.set([
    {
      address: 'held',
      createTransport: async () => {
        dialling.resolve()
        return new Promise<ClientTransportOf<HubProtocol>>(() => {})
      },
    },
  ])
  const publishing = expect(f.publish()).rejects.toSatisfy((error) =>
    HubClientErrors.isDirect(error, 'HUB_CONNECTION_REPLACED'),
  )
  await dialling.promise
  f.set([f.candidate(f.good.url)])
  await expect(f.adapter.reconnect()).resolves.toBe(true)
  await publishing
  expect(f.requests).not.toContain('publish')
}, 30_000)

test('candidate timeouts grow after a timed out round and reset on reconnect', async () => {
  const f = await fixture()
  let signals: Array<AbortSignal> = []
  f.set([
    {
      address: f.good.url,
      createTransport: async (signal) => {
        signals.push(signal)
        await sleep(3400)
        return new ClientTransport<HubProtocol>({ url: f.good.url })
      },
    },
  ])
  await expect(f.publish()).rejects.toThrow()
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
  expect(signals).toHaveLength(2)
  expect(signals[0]?.aborted).toBe(true)
  expect(signals[1]?.aborted).toBe(false)
  signals = []
  await expect(f.adapter.reconnect()).resolves.toBe(false)
  expect(signals[0]?.aborted).toBe(true)
}, 30_000)

for (const stage of ['transport', 'identity'] as const) {
  test(`replacement bounds an uncancellable legacy ${stage} opening and closes late transports`, async () => {
    const f = await fixture()
    const identity = randomIdentity()
    const held = defer<ClientTransportOf<HubProtocol>>()
    let signal: AbortSignal | undefined
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      backoffBaseMs: 100,
      backoffMaxMs: 100,
      authenticatedHub: {
        identity,
        getHubDID: () => f.good.identity.id,
        resolveHubDID:
          stage === 'identity'
            ? async (value) => {
                signal = value
                return new Promise<string>(() => {})
              }
            : undefined,
        createTransport: async (value) => {
          signal = value
          return held.promise
        },
      },
    })
    cleanup.push(adapter.dispose)
    const started = Date.now()
    await expect(adapter.reconnect()).resolves.toBe(false)
    expect(Date.now() - started).toBeGreaterThanOrEqual(29_000)
    expect(Date.now() - started).toBeLessThan(33_000)
    expect(signal?.aborted).toBe(true)
    await adapter.dispose()
    const transport = new ClientTransport<HubProtocol>({ url: f.wrong.url })
    const dispose = vi.spyOn(transport, 'dispose')
    held.resolve(transport)
    if (stage === 'transport')
      await expect.poll(() => dispose.mock.calls.length, { timeout: 20_000 }).toBe(1)
    else await transport.dispose()
    expect(f.wrong.requests).toEqual([])
  }, 45_000)
}

test('a declined mixed round asks again only after reconnect', async () => {
  const f = await fixture()
  f.set([
    f.candidate(f.wrong.url),
    {
      address: 'offline',
      createTransport: async () => {
        throw new Error('offline')
      },
    },
  ])
  await expect(f.publish()).rejects.toThrow()
  await expect.poll(f.rounds, { timeout: 10_000 }).toBeGreaterThan(4)
  expect(f.denied).toHaveBeenCalledTimes(1)
  await expect(f.adapter.reconnect()).resolves.toBe(false)
  expect(f.denied).toHaveBeenCalledTimes(2)
  f.set([f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 10_000 }).toBe(true)
}, 30_000)

test('a timeout alongside another identity remains retryable after refusal', async () => {
  const f = await fixture()
  const timeouts = holdCandidateTimeouts()
  const stalled = defer<void>()
  f.set([
    {
      address: 'silent',
      createTransport: async () => {
        stalled.resolve()
        return new Promise<ClientTransportOf<HubProtocol>>(() => {})
      },
    },
    f.candidate(f.wrong.url),
  ])
  const rejected = expect(f.publish()).rejects.toThrow()
  await stalled.promise
  timeouts.expireFirst()
  await rejected
  await expect.poll(() => f.denied.mock.calls.length, { timeout: 20_000 }).toBe(1)
  expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: f.wrong.url })
  f.set([f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
  expect(f.wrong.requests).toEqual(['hub/v1/info'])
}, 30_000)

test('a missing signature alongside another identity provides no identity evidence', async () => {
  const f = await fixture()
  holdCandidateTimeouts()
  const unsigned = await startTestRelay({ identity: f.good.identity, signReply: false })
  cleanup.unshift(unsigned.close)
  f.set([f.candidate(unsigned.url), f.candidate(f.wrong.url)])
  await expect(f.publish()).rejects.toThrow()
  expect(f.denied).toHaveBeenCalledWith({ refusedDID: f.good.identity.id, address: f.wrong.url })
  f.set([f.candidate(f.good.url)])
  await expect.poll(() => f.adapter.connected, { timeout: 20_000 }).toBe(true)
  expect(unsigned.requests).toEqual(['hub/v1/info'])
}, 30_000)

test('authenticated denial still allows a later acceptable address', async () => {
  const f = await fixture()
  holdCandidateTimeouts()
  const denied = await startTestRelay({
    identity: f.good.identity,
    signReply: true,
    allowedDIDs: [],
  })
  cleanup.unshift(denied.close)
  f.set([f.candidate(denied.url), f.candidate(f.good.url)])
  await f.publish()
  expect(f.denied).not.toHaveBeenCalled()
  expect(denied.requests).toEqual(['hub/v1/info'])
}, 30_000)
