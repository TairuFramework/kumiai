import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import { type HubProtocol, isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import { createSharedHub } from '@kumiai/hub-tunnel'
import { defer, sleep } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { HubStoreChangedError } from '../src/errors.js'
import { createHubLike } from '../src/hub-like.js'
import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'
import { createSenderScopedHubView } from '../src/sender-scoped-hub-view.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'
import { startTestRelay } from './support/relay.js'

const cleanup: Array<() => Promise<void>> = []
afterEach(async () => {
  vi.useRealTimers()
  vi.restoreAllMocks()
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('identity precedes receive proof replay and readiness', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const calls: Array<string> = []
  const held = defer<void>()
  const client = new Client<HubProtocol>({
    identity,
    serverID: relay.identity.id,
    transport: new ClientTransport<HubProtocol>({
      url: relay.url,
      fetch: async (input, init) => {
        calls.push('info')
        await held.promise
        return fetch(input, init)
      },
    }),
  })
  const createChannel = client.createChannel.bind(client)
  vi.spyOn(client, 'createChannel').mockImplementation((...args) => {
    calls.push('receive')
    return createChannel(...args)
  })
  const params = {
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    createClient: () => client,
  }
  const adapter = createHubLike(params)
  cleanup.push(adapter.dispose)
  const proof = vi.fn(async () => 'proof')
  const pending = adapter
    .publish({ senderDID: identity.id, topicID: 'topic', payload: new Uint8Array(), proof })
    .catch(() => {})
  await vi.waitFor(() => expect(calls.length).toBeGreaterThan(0))
  try {
    expect(calls).toEqual(['info'])
    expect(proof).not.toHaveBeenCalled()
  } finally {
    held.resolve()
    await pending
  }
})

test('store mismatch permanently closes this adapter', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  let creations = 0
  const client = new Client<HubProtocol>({
    identity,
    serverID: relay.identity.id,
    transport: new ClientTransport<HubProtocol>({ url: relay.url }),
  })
  const acknowledgements: Array<unknown> = []
  const createChannel = client.createChannel.bind(client)
  const receives = vi.spyOn(client, 'createChannel').mockImplementation((...args) => {
    const channel = createChannel(...args)
    const send = channel.send.bind(channel)
    vi.spyOn(channel, 'send').mockImplementation((value) => {
      acknowledgements.push(value)
      return send(value)
    })
    return channel
  })
  const requests = vi.spyOn(client, 'request')
  const proof = vi.fn(async () => 'proof')
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: 'another-store',
    createClient: () => {
      creations++
      return client
    },
  })
  cleanup.push(adapter.dispose)
  const entry = { publishID: 'pending', payload: new Uint8Array([1, 2]) }
  const journal = [entry]
  const cursor = { source: 'hub:expected', position: 'saved-position' }
  const journalBefore = structuredClone(journal)
  const cursorBefore = structuredClone(cursor)
  vi.useFakeTimers()
  const statuses: Array<string> = []
  adapter.events?.on('status', (event) => {
    statuses.push(event.type)
  })
  await expect(
    (async () => {
      await adapter.connectionGate?.ready()
      await adapter.publish({
        senderDID: identity.id,
        topicID: 'A'.repeat(43),
        payload: entry.payload,
        proof,
      })
      journal.splice(0)
      cursor.position = 'advanced'
    })(),
  ).rejects.toMatchObject({
    expectedStoreID: 'another-store',
    observedStoreID: await relay.store.storeID(),
  })
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  await expect(adapter.retryNow()).rejects.toBeInstanceOf(HubStoreChangedError)
  await vi.advanceTimersByTimeAsync(120_000)
  expect(statuses).not.toContain('reconnecting')
  expect(receives.mock.calls.length + acknowledgements.length + proof.mock.calls.length).toBe(0)
  expect(requests.mock.calls.map(([procedure]) => procedure)).toEqual(['hub/v1/info'])
  expect(creations).toBe(1)
  const journalAfter = structuredClone(journal)
  expect(journalAfter).toEqual(journalBefore)
  expect(cursor).toEqual(cursorBefore)
})

test('offline and shared views retain one immutable expectation', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const held = defer<void>()
  const started = defer<void>()
  const hubStoreID = await relay.store.storeID()
  const topic = { subscriberDID: identity.id, topicID: 'A'.repeat(43) }
  await relay.store.subscribe(topic)
  const topicBefore = await relay.store.fetchTopic(topic)
  let creations = 0
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID,
    createClient: () => {
      creations++
      return new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        transport: new ClientTransport<HubProtocol>({
          url: relay.url,
          fetch: async (input, init) => {
            started.resolve()
            await held.promise
            return fetch(input, init)
          },
        }),
      })
    },
  })
  cleanup.push(adapter.dispose)
  const shared = createSharedHub({ hub: adapter, hubStoreID })
  const view = shared.createView()
  expect(view.connectionGate).toBe(adapter.connectionGate)
  expect(createPeerScopedHubView({ hub: view, peerDID: identity.id }).connectionGate).toBe(
    adapter.connectionGate,
  )
  expect(createSenderScopedHubView({ hub: adapter, peerDID: identity.id }).connectionGate).toBe(
    adapter.connectionGate,
  )
  expect(() => shared.createView({ hubStoreID: 'conflict' })).toThrow()
  expect(() =>
    createPeerScopedHubView({ hub: view, peerDID: identity.id, hubStoreID: 'conflict' }),
  ).toThrow()
  expect(creations).toBe(0)
  const ready = view.connectionGate?.ready()
  await started.promise
  let drained = false
  const drain = view.connectionGate?.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  held.resolve()
  await ready
  await drain
  expect(drained).toBe(true)
  const topicAfter = await relay.store.fetchTopic(topic)
  expect(topicAfter).toEqual(topicBefore)
  shared.dispose()
})

test('replaced connections cannot dispatch prepared work', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const clients: Array<Client<HubProtocol>> = []
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      const client = new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        transport: new ClientTransport<HubProtocol>({ url: relay.url }),
      })
      clients.push(client)
      return client
    },
  })
  cleanup.push(adapter.dispose)
  await adapter.connectionGate?.ready()
  const old = clients[0]
  if (old == null) throw new Error('missing client')
  const requests = clients.map((client) => vi.spyOn(client, 'request'))
  const held = defer<void>()
  const started = defer<void>()
  const pending = adapter.publish({
    senderDID: identity.id,
    topicID: 'topic',
    payload: new Uint8Array(),
    proof: async () => {
      started.resolve()
      await held.promise
      return 'proof'
    },
  })
  const rejected = expect(pending).rejects.toThrow('replaced')
  await started.promise
  await old.dispose()
  await vi.waitFor(() => expect(clients.length).toBeGreaterThan(1))
  await adapter.connectionGate?.ready()
  for (const client of clients.slice(1)) requests.push(vi.spyOn(client, 'request'))
  let drained = false
  let released = false
  const draining = adapter.connectionGate?.drained().then(() => {
    expect(released).toBe(true)
    drained = true
  })
  released = true
  held.resolve()
  await rejected
  await draining
  expect(drained).toBe(true)
  const oldGenerationDispatches = requests
    .flatMap((request) => request.mock.calls)
    .filter(([procedure]) => procedure === 'hub/v1/publish')
  expect(oldGenerationDispatches).toEqual([])
  await adapter.connectionGate?.drained()
})

test('checked identity precedes retained replay and chain pacing after reconnect', async () => {
  const relay = await startTestRelay({ authorize: () => true, signReply: true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const clients: Array<ClientTransport<HubProtocol>> = []
  let checking = false
  const held = defer<void>()
  const started = defer<void>()
  const calls: Array<string> = []
  const replayStarted = defer<void>()
  const replayHeld = defer<void>()
  const proof = vi.fn(async () => {
    replayStarted.resolve()
    await replayHeld.promise
    throw new Error('local proof unavailable')
  })
  const pacer = { acquire: vi.fn(async () => {}) }
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    pacer,
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    authenticatedHub: {
      identity,
      getHubDID: () => relay.identity.id,
      createTransport: () => {
        const transport = new ClientTransport<HubProtocol>({
          url: relay.url,
          fetch: async (input, init) => {
            if (checking) {
              calls.push('info')
              started.resolve()
              await held.promise
            }
            return fetch(input, init)
          },
        })
        clients.push(transport)
        return transport
      },
    },
  })
  cleanup.push(adapter.dispose)
  cleanup.push(async () => {
    held.resolve()
    replayHeld.resolve()
  })
  const topicID = 'A'.repeat(43)
  await adapter.subscribe({ subscriberDID: identity.id, topicID })
  checking = true
  const old = clients[0]
  if (old == null) throw new Error('missing transport')
  await old.dispose()
  await started.promise
  await adapter.subscribe({
    subscriberDID: identity.id,
    topicID: 'B'.repeat(43),
    proof,
  })
  const paceCount = pacer.acquire.mock.calls.length
  const chain = adapter.chain?.info({ chainID: 'A'.repeat(43) }).catch(() => {})
  expect(calls).toEqual(['info'])
  expect(proof).not.toHaveBeenCalled()
  expect(pacer.acquire).toHaveBeenCalledTimes(paceCount)
  let replayReleased = false
  let drained = false
  const draining = adapter.connectionGate?.drained().then(() => {
    expect(replayReleased).toBe(true)
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  checking = false
  held.resolve()
  await replayStarted.promise
  let replayDrained = false
  const replayDraining = adapter.connectionGate?.drained().then(() => {
    expect(replayReleased).toBe(true)
    replayDrained = true
  })
  replayReleased = true
  replayHeld.resolve()
  await replayDraining
  expect(replayDrained).toBe(true)
  await chain
  await adapter.connectionGate?.ready()
  await draining
  expect(proof).toHaveBeenCalledOnce()
})

test('a reconnect mismatch blocks retained subscriptions and all new work', async () => {
  const identity = randomIdentity()
  const first = await startTestRelay({ authorize: () => true, identity })
  const replacement = await startTestRelay({ authorize: () => true, identity })
  cleanup.push(first.close, replacement.close)
  const caller = randomIdentity()
  const clients: Array<Client<HubProtocol>> = []
  const held = defer<void>()
  const checking = defer<void>()
  const mismatch = defer<unknown>()
  const proof = vi.fn(async () => 'proof')
  const calls: Array<string> = []
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: caller.id,
    hubStoreID: await first.store.storeID(),
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      const reconnect = clients.length > 0
      const client = new Client<HubProtocol>({
        identity: caller,
        serverID: identity.id,
        transport: new ClientTransport<HubProtocol>({
          url: reconnect ? replacement.url : first.url,
          fetch: async (input, init) => {
            if (reconnect) {
              checking.resolve()
              await held.promise
            }
            return fetch(input, init)
          },
        }),
      })
      if (reconnect) {
        const request = client.request.bind(client)
        vi.spyOn(client, 'request').mockImplementation((procedure, options) => {
          calls.push(procedure)
          return request(procedure, options)
        })
        vi.spyOn(client, 'createChannel').mockImplementation(() => {
          calls.push('receive')
          throw new Error('unchecked receive')
        })
      }
      clients.push(client)
      return client
    },
  })
  cleanup.push(adapter.dispose)
  adapter.events?.on('status', (event) => {
    if (event.type === 'disconnected' && event.error instanceof HubStoreChangedError)
      mismatch.resolve(event.error)
  })
  await adapter.subscribe({ subscriberDID: caller.id, topicID: 'A'.repeat(43) })
  await clients[0]?.dispose()
  await checking.promise
  await adapter.subscribe({ subscriberDID: caller.id, topicID: 'B'.repeat(43), proof })
  expect(calls).toEqual(['hub/v1/info'])
  vi.useFakeTimers()
  const statuses: Array<string> = []
  adapter.events?.on('status', (event) => {
    statuses.push(event.type)
  })
  held.resolve()
  expect(await mismatch.promise).toBeInstanceOf(HubStoreChangedError)
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  await adapter.connectionGate?.drained()
  expect(calls).toEqual(['hub/v1/info'])
  expect(proof).not.toHaveBeenCalled()
  await vi.advanceTimersByTimeAsync(120_000)
  expect(statuses).not.toContain('reconnecting')
  expect(calls).toEqual(['hub/v1/info'])
  expect(clients).toHaveLength(2)
})

test('late identity success after disposal cannot expose a connection', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const held = defer<void>()
  const checking = defer<void>()
  const client = new Client<HubProtocol>({
    identity,
    serverID: relay.identity.id,
    transport: new ClientTransport<HubProtocol>({
      url: relay.url,
      fetch: async (input, init) => {
        checking.resolve()
        await held.promise
        return fetch(input, init)
      },
    }),
  })
  const receives = vi.spyOn(client, 'createChannel')
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    createClient: () => client,
  })
  cleanup.push(adapter.dispose)
  const ready = adapter.connectionGate?.ready()
  const rejected = expect(ready).rejects.toThrow()
  await checking.promise
  await adapter.dispose()
  held.resolve()
  await rejected
  await adapter.connectionGate?.drained()
  expect(receives).not.toHaveBeenCalled()
  await expect(adapter.connectionGate?.ready()).rejects.toThrow('disposed')
})

for (const suspension of ['queue', 'pacer', 'proof'] as const) {
  test(`subscription ${suspension} work cannot cross a checked connection replacement`, async () => {
    const relay = await startTestRelay({ authorize: () => true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const clients = Array.from(
      { length: 2 },
      () =>
        new Client<HubProtocol>({
          identity,
          serverID: relay.identity.id,
          transport: new ClientTransport<HubProtocol>({ url: relay.url }),
        }),
    )
    for (const client of clients) cleanup.push(() => client.dispose())
    const requests = clients.map((client) => vi.spyOn(client, 'request'))
    const held = defer<void>()
    const started = defer<void>()
    let connection = 0
    let checked = true
    const topics = new TopicSubscriptions({
      signal: new AbortController().signal,
      getClient: () => (checked ? (clients[connection] ?? null) : null),
      getConnection: () => connection,
      isDisposed: () => false,
      pacer: {
        acquire: async () => {
          if (suspension === 'pacer') {
            started.resolve()
            await held.promise
          }
        },
      },
    })
    const proof = vi.fn(async () => {
      if (suspension !== 'pacer') {
        started.resolve()
        await held.promise
      }
      return 'proof'
    })
    const pending = topics.subscribe('A'.repeat(43), { proof })
    await started.promise
    const queuedProof = vi.fn(async () => 'queued-proof')
    const queued =
      suspension === 'queue'
        ? topics.subscribe('A'.repeat(43), { proof: queuedProof })
        : Promise.resolve()
    const factoryCount = proof.mock.calls.length
    connection = 1
    checked = false
    held.resolve()
    await pending
    await queued
    expect(proof).toHaveBeenCalledTimes(factoryCount)
    expect(queuedProof).not.toHaveBeenCalled()
    expect(requests.flatMap((request) => request.mock.calls)).toEqual([])
    checked = true
    expect(requests.flatMap((request) => request.mock.calls)).toEqual([])
    expect(queuedProof).not.toHaveBeenCalled()
    await topics.drained()
  })
}

for (const suspension of ['pacer', 'proof'] as const) {
  test(`drain waits for disposed publication ${suspension} work`, async () => {
    const relay = await startTestRelay({ authorize: () => true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const held = defer<void>()
    const started = defer<void>()
    const client = new Client<HubProtocol>({
      identity,
      serverID: relay.identity.id,
      transport: new ClientTransport<HubProtocol>({ url: relay.url }),
    })
    const requests = vi.spyOn(client, 'request')
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      hubStoreID: await relay.store.storeID(),
      createClient: () => client,
      pacer: {
        acquire: async () => {
          if (suspension === 'pacer') {
            started.resolve()
            await held.promise
          }
        },
      },
    })
    cleanup.push(adapter.dispose)
    const pending = adapter.publish({
      senderDID: identity.id,
      topicID: 'A'.repeat(43),
      payload: new Uint8Array(),
      proof: async () => {
        started.resolve()
        if (suspension === 'proof') await held.promise
        return 'proof'
      },
    })
    const rejected = expect(pending).rejects.toThrow('replaced')
    await started.promise
    await adapter.dispose()
    let drained = false
    let released = false
    const draining = adapter.connectionGate?.drained().then(() => {
      expect(released).toBe(true)
      drained = true
    })
    released = true
    held.resolve()
    await rejected
    await draining
    expect(drained).toBe(true)
    expect(requests.mock.calls.map(([procedure]) => procedure)).toEqual(['hub/v1/info'])
  })
}

for (const suspension of ['pacer', 'proof'] as const) {
  test(`subscription drain waits for held replay ${suspension} work`, async () => {
    const relay = await startTestRelay({ authorize: () => true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const client = new Client<HubProtocol>({
      identity,
      serverID: relay.identity.id,
      transport: new ClientTransport<HubProtocol>({ url: relay.url }),
    })
    cleanup.push(() => client.dispose())
    const requests = vi.spyOn(client, 'request')
    const held = defer<void>()
    const started = defer<void>()
    let disposed = false
    const topics = new TopicSubscriptions({
      signal: new AbortController().signal,
      getClient: () => client,
      getConnection: () => 1,
      isDisposed: () => disposed,
      pacer: {
        acquire: async () => {
          if (suspension === 'pacer') {
            started.resolve()
            await held.promise
          }
        },
      },
    })
    topics.retain('A'.repeat(43), {
      proof: async () => {
        started.resolve()
        await held.promise
        return 'proof'
      },
    })
    const pending = topics.resubscribe('A'.repeat(43))
    const rejected = expect(pending).rejects.toThrow('replaced')
    await started.promise
    disposed = true
    let drained = false
    let released = false
    const draining = topics.drained().then(() => {
      expect(released).toBe(true)
      drained = true
    })
    released = true
    held.resolve()
    await rejected
    await draining
    expect(drained).toBe(true)
    expect(requests.mock.calls).toEqual([])
  })
}

test('late identity transport success cannot expose a superseded client', async () => {
  const relay = await startTestRelay({ authorize: () => true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const firstHeld = defer<void>()
  const secondHeld = defer<void>()
  const firstStarted = defer<void>()
  const firstReturned = defer<void>()
  const secondStarted = defer<void>()
  const clients: Array<Client<HubProtocol>> = []
  const calls: Array<string> = []
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: () => {
      const index = clients.length
      const client = new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        requestTimeoutMs: index === 0 ? 50 : 10_000,
        transport: new ClientTransport<HubProtocol>({
          url: relay.url,
          fetch: async (input, init) => {
            if (index === 0) {
              firstStarted.resolve()
              await firstHeld.promise
              const response = await fetch(input, { ...init, signal: undefined })
              firstReturned.resolve()
              return response
            }
            secondStarted.resolve()
            await secondHeld.promise
            return fetch(input, init)
          },
        }),
      })
      const request = client.request.bind(client)
      vi.spyOn(client, 'request').mockImplementation((procedure, options) => {
        calls.push(`${index}:${procedure}`)
        return request(procedure, options)
      })
      const createChannel = client.createChannel.bind(client)
      vi.spyOn(client, 'createChannel').mockImplementation((...args) => {
        calls.push(`${index}:receive`)
        return createChannel(...args)
      })
      clients.push(client)
      return client
    },
  })
  cleanup.push(adapter.dispose)
  const initial = Promise.resolve(adapter.connectionGate?.ready()).then(
    () => null,
    (error: unknown) => error,
  )
  await firstStarted.promise
  expect(await initial).toBeInstanceOf(Error)
  await secondStarted.promise
  firstHeld.resolve()
  await firstReturned.promise
  await sleep(10)
  expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info'])
  expect(clients).toHaveLength(2)
  secondHeld.resolve()
  await adapter.retryNow()
  await adapter.connectionGate?.ready()
  expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info', '1:receive'])
})

for (const suspension of ['pacer', 'proof'] as const) {
  test(`replacement identity gates queued subscription ${suspension} continuations`, async () => {
    const relay = await startTestRelay({ authorize: () => true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const held = defer<void>()
    const started = defer<void>()
    const checking = defer<void>()
    const identityHeld = defer<void>()
    const clients: Array<Client<HubProtocol>> = []
    const calls: Array<string> = []
    let holdPacer = suspension === 'pacer'
    let oldProof = suspension === 'proof'
    const proof = vi.fn(async () => {
      if (oldProof) {
        oldProof = false
        started.resolve()
        await held.promise
        return 'obsolete-proof'
      }
      throw new Error('local proof unavailable')
    })
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      hubStoreID: await relay.store.storeID(),
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      pacer: {
        acquire: async () => {
          if (holdPacer) {
            holdPacer = false
            started.resolve()
            await held.promise
          }
        },
      },
      createClient: () => {
        const index = clients.length
        const client = new Client<HubProtocol>({
          identity,
          serverID: relay.identity.id,
          transport: new ClientTransport<HubProtocol>({
            url: relay.url,
            fetch: async (input, init) => {
              if (index > 0) {
                checking.resolve()
                await identityHeld.promise
              }
              return fetch(input, init)
            },
          }),
        })
        const request = client.request.bind(client)
        vi.spyOn(client, 'request').mockImplementation((procedure, options) => {
          calls.push(`${index}:${procedure}`)
          return request(procedure, options)
        })
        clients.push(client)
        return client
      },
    })
    cleanup.push(adapter.dispose)
    cleanup.push(async () => {
      held.resolve()
      identityHeld.resolve()
    })
    await adapter.connectionGate?.ready()
    const topicID = 'A'.repeat(43)
    const pending = Promise.resolve(
      adapter.subscribe({ subscriberDID: identity.id, topicID, proof }),
    ).catch(() => {})
    await started.promise
    const queued = Promise.resolve(
      adapter.subscribe({ subscriberDID: identity.id, topicID, proof }),
    ).catch(() => {})
    await clients[0]?.dispose()
    await checking.promise
    const factoryCount = proof.mock.calls.length
    held.resolve()
    await sleep(10)
    expect(proof).toHaveBeenCalledTimes(factoryCount)
    expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info'])
    identityHeld.resolve()
    await pending
    await queued
    await adapter.connectionGate?.ready()
    expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info'])
    expect(proof.mock.calls.length).toBeGreaterThan(factoryCount)
  })
}

test.each(['connected', 'opening', 'reconnecting'] as const)(
  'late pin checks the current %s connection before new operations',
  async (phase) => {
    const relay = await startTestRelay({ authorize: () => true, signReply: true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const clients: Array<Client<HubProtocol>> = []
    const dialStarted = defer<void>()
    const dialHeld = defer<void>()
    const checkStarted = defer<void>()
    const checkHeld = defer<void>()
    cleanup.push(async () => {
      dialHeld.resolve()
      checkHeld.resolve()
    })
    let holdDial = phase === 'opening'
    let holdCheck = false
    const requests: Array<string> = []
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      createClient: async () => {
        if (holdDial) {
          dialStarted.resolve()
          await dialHeld.promise
        }
        const client = new Client<HubProtocol>({
          identity,
          serverID: relay.identity.id,
          transport: new ClientTransport<HubProtocol>({
            url: relay.url,
            fetch: async (input, init) => {
              if (holdCheck) {
                checkStarted.resolve()
                await checkHeld.promise
              }
              return fetch(input, init)
            },
          }),
          verifyReply: isVerifiableHubProcedure,
        })
        const request = client.request.bind(client)
        vi.spyOn(client, 'request').mockImplementation((procedure, options) => {
          requests.push(procedure)
          const pending = request(procedure, options)
          if (procedure === 'hub/v1/info') {
            void pending.then(() => requests.push('info-succeeded')).catch(() => {})
          }
          return pending
        })
        clients.push(client)
        return client
      },
    })
    cleanup.push(adapter.dispose)
    const topicID = 'L'.repeat(43)
    const subscription = adapter.subscribe({ subscriberDID: identity.id, topicID })
    if (phase === 'opening') await dialStarted.promise
    else await subscription
    const receives = clients.map((client) => vi.spyOn(client, 'createChannel'))
    if (phase === 'reconnecting') {
      holdDial = true
      await clients[0]?.dispose()
      await dialStarted.promise
    }
    holdCheck = true
    adapter.pinStoreID(await relay.store.storeID())
    expect(adapter.connectionGate?.expectedStoreID).toBe(await relay.store.storeID())
    const ready = adapter.connectionGate?.ready()
    const additional = Promise.resolve(
      adapter.subscribe({ subscriberDID: identity.id, topicID: 'N'.repeat(43) }),
    )
    const publish = adapter.publish({
      senderDID: identity.id,
      topicID,
      payload: new Uint8Array([1]),
    })
    holdDial = false
    dialHeld.resolve()
    await checkStarted.promise
    expect(requests).not.toContain('hub/v1/publish')
    expect(adapter.connected).toBe(phase === 'connected')
    await Promise.resolve()
    if (phase === 'reconnecting') {
      expect(requests.slice(requests.indexOf('hub/v1/info'))).toEqual(['hub/v1/info'])
    }
    checkHeld.resolve()
    holdCheck = false
    await ready
    await subscription
    await publish
    await additional
    if (phase === 'reconnecting') {
      const current = requests.slice(requests.indexOf('hub/v1/info'))
      expect(current.indexOf('hub/v1/subscribe')).toBeGreaterThan(current.indexOf('info-succeeded'))
      expect(current).toContain('info-succeeded')
    }
    expect(requests.filter((procedure) => procedure === 'hub/v1/info')).toHaveLength(1)
    for (const receive of receives) expect(receive).not.toHaveBeenCalled()
    adapter.pinStoreID(await relay.store.storeID())
    await adapter.connectionGate?.ready()
    expect(requests.filter((procedure) => procedure === 'hub/v1/info')).toHaveLength(1)
    expect(() => adapter.pinStoreID('conflicting-store')).toThrow()
    const beforeReconnect = clients.length
    await clients.at(-1)?.dispose()
    await vi.waitFor(() => expect(clients.length).toBeGreaterThan(beforeReconnect))
    await adapter.connectionGate?.ready()
    expect(requests.filter((procedure) => procedure === 'hub/v1/info')).toHaveLength(2)
    await expect(
      adapter.fetchTopic({ subscriberDID: identity.id, topicID }),
    ).resolves.toHaveProperty('messages')
  },
)

test('pinning after disposal fails without opening a connection', async () => {
  const createClient = vi.fn()
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: 'did:key:disposed',
    createClient,
  })
  await adapter.dispose()
  expect(() => adapter.pinStoreID('store')).toThrow('disposed')
  expect(adapter.connectionGate).toBeUndefined()
  expect(createClient).not.toHaveBeenCalled()
})

test.each(['publish', 'subscribe', 'fetch', 'chain'] as const)(
  'late pin fences %s work already suspended before dispatch',
  async (operation) => {
    const relay = await startTestRelay({ authorize: () => true, signReply: true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const held = defer<void>()
    const started = defer<void>()
    const checking = defer<void>()
    const checked = defer<void>()
    cleanup.push(async () => {
      held.resolve()
      checked.resolve()
    })
    let pinning = false
    let suspended = false
    const calls: Array<string> = []
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      authenticatedHub: {
        identity,
        getHubDID: () => relay.identity.id,
        createTransport: () =>
          new ClientTransport<HubProtocol>({
            url: relay.url,
            fetch: async (input, init) => {
              if (pinning) {
                checking.resolve()
                await checked.promise
              }
              return fetch(input, init)
            },
          }),
      },
      pacer: {
        acquire: async () => {
          if (suspended) {
            started.resolve()
            await held.promise
            calls.push('paced')
          }
        },
      },
    })
    cleanup.push(adapter.dispose)
    const topicID = 'P'.repeat(43)
    await adapter.subscribe({ subscriberDID: identity.id, topicID })
    suspended = true
    const requests = vi.spyOn(Client.prototype, 'request')
    const pending =
      operation === 'publish'
        ? adapter.publish({ senderDID: identity.id, topicID, payload: new Uint8Array([2]) })
        : operation === 'subscribe'
          ? adapter.subscribe({ subscriberDID: identity.id, topicID: 'Q'.repeat(43) })
          : operation === 'fetch'
            ? adapter.fetchTopic({ subscriberDID: identity.id, topicID })
            : adapter.chain?.info({ chainID: 'C'.repeat(43) })
    const result = Promise.resolve(pending).catch(() => {})
    await started.promise
    pinning = true
    adapter.pinStoreID(await relay.store.storeID())
    await checking.promise
    expect(requests.mock.calls.map(([procedure]) => procedure)).toEqual(['hub/v1/info'])
    let finished = false
    void result.then(() => {
      finished = true
    })
    held.resolve()
    await vi.waitFor(() => expect(calls).toContain('paced'))
    expect(finished).toBe(false)
    expect(requests.mock.calls.map(([procedure]) => procedure)).toEqual(['hub/v1/info'])
    checked.resolve()
    await result
    if (operation !== 'chain') await pending
    await adapter.connectionGate?.ready()
    expect(requests.mock.calls.length).toBeGreaterThan(1)
  },
)

test('a late pin mismatch closes existing receivers and remains terminal', async () => {
  const relay = await startTestRelay({ authorize: () => true, signReply: true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const createClient = vi.fn(
    () =>
      new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        verifyReply: isVerifiableHubProcedure,
        transport: new ClientTransport<HubProtocol>({ url: relay.url }),
      }),
  )
  const adapter = createHubLike({ runtime: createRuntime(), localDID: identity.id, createClient })
  cleanup.push(adapter.dispose)
  const inbox = adapter.receive({ subscriberDID: identity.id })[Symbol.asyncIterator]()
  await adapter.subscribe({ subscriberDID: identity.id, topicID: 'M'.repeat(43) })
  expect(adapter.connected).toBe(true)
  const states: Array<boolean> = []
  adapter.events?.on('status', (event) => {
    if (event.type === 'disconnected') states.push(adapter.connected)
  })
  adapter.pinStoreID('missing-store')
  expect(adapter.connected).toBe(true)
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(adapter.connected).toBe(false)
  expect(states).toEqual([false])
  await expect(inbox.next()).resolves.toMatchObject({ done: true })
  await expect(adapter.retryNow()).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(createClient).toHaveBeenCalledOnce()
})

test.each(['construction', 'late'] as const)(
  '%s pin retains offline subscriptions while publish and fetch reject promptly',
  async (pin) => {
    const relay = await startTestRelay({ authorize: () => true, signReply: true })
    cleanup.push(relay.close)
    const identity = randomIdentity()
    const hubStoreID = await relay.store.storeID()
    const dialStarted = defer<void>()
    const dialHeld = defer<void>()
    const checkStarted = defer<void>()
    const checkHeld = defer<void>()
    let offline = true
    let attempts = 0
    const requests: Array<string> = []
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: identity.id,
      ...(pin === 'construction' ? { hubStoreID } : {}),
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      createClient: async () => {
        if (++attempts > 1) {
          dialStarted.resolve()
          await dialHeld.promise
        }
        if (offline) throw new Error('offline dial')
        const client = new Client<HubProtocol>({
          identity,
          serverID: relay.identity.id,
          verifyReply: isVerifiableHubProcedure,
          transport: new ClientTransport<HubProtocol>({
            url: relay.url,
            fetch: async (input, init) => {
              checkStarted.resolve()
              await checkHeld.promise
              return fetch(input, init)
            },
          }),
        })
        const request = client.request.bind(client)
        vi.spyOn(client, 'request').mockImplementation((procedure, options) => {
          requests.push(procedure)
          return request(procedure, options)
        })
        return client
      },
    })
    cleanup.push(adapter.dispose)
    cleanup.push(async () => {
      dialHeld.resolve()
      checkHeld.resolve()
    })
    const topicID = 'O'.repeat(43)
    await expect(adapter.info?.()).rejects.toThrow('offline dial')
    await dialStarted.promise
    if (pin === 'late') adapter.pinStoreID(hubStoreID)
    await expect(
      adapter.publish({ senderDID: identity.id, topicID, payload: new Uint8Array() }),
    ).rejects.toThrow('hub not connected: a reconnect is in progress')
    await expect(adapter.fetchTopic({ subscriberDID: identity.id, topicID })).rejects.toThrow(
      'hub not connected: a reconnect is in progress',
    )
    await adapter.subscribe({ subscriberDID: identity.id, topicID })
    expect(requests).toEqual([])
    const reconnected = adapter.retryNow()
    offline = false
    dialHeld.resolve()
    await checkStarted.promise
    expect(requests).toEqual(['hub/v1/info'])
    checkHeld.resolve()
    expect(await reconnected).toBe(true)
    await adapter.connectionGate?.ready()
    expect(requests).toEqual(['hub/v1/info', 'hub/v1/subscribe'])
    await expect(
      adapter.fetchTopic({ subscriberDID: identity.id, topicID }),
    ).resolves.toMatchObject({ messages: [] })
  },
)

test('connected agrees with lifecycle events across open drop reconnect and disposal', async () => {
  const relay = await startTestRelay({ authorize: () => true, signReply: true })
  cleanup.push(relay.close)
  const identity = randomIdentity()
  const clients: Array<Client<HubProtocol>> = []
  const dialStarted = defer<void>()
  const dialHeld = defer<void>()
  const disconnected = defer<void>()
  const reconnected = defer<void>()
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    hubStoreID: await relay.store.storeID(),
    backoffBaseMs: 1,
    backoffMaxMs: 1,
    backoffJitter: 0,
    createClient: async () => {
      if (clients.length > 0) {
        dialStarted.resolve()
        await dialHeld.promise
      }
      const client = new Client<HubProtocol>({
        identity,
        serverID: relay.identity.id,
        verifyReply: isVerifiableHubProcedure,
        transport: new ClientTransport<HubProtocol>({ url: relay.url }),
      })
      clients.push(client)
      return client
    },
  })
  cleanup.push(adapter.dispose)
  cleanup.push(async () => dialHeld.resolve())
  const statuses: Array<{ type: string; connected: boolean }> = []
  adapter.events?.on('status', (event) => {
    statuses.push({ type: event.type, connected: adapter.connected })
    if (event.type === 'disconnected') disconnected.resolve()
    if (event.type === 'connected' && clients.length > 1) reconnected.resolve()
  })
  expect(adapter.connected).toBe(false)
  await adapter.connectionGate?.ready()
  expect(adapter.connected).toBe(true)
  await clients[0]?.dispose()
  await disconnected.promise
  expect(adapter.connected).toBe(false)
  await dialStarted.promise
  expect(adapter.connected).toBe(false)
  dialHeld.resolve()
  await reconnected.promise
  expect(adapter.connected).toBe(true)
  expect(statuses).toEqual([
    { type: 'connected', connected: true },
    { type: 'disconnected', connected: false },
    { type: 'reconnecting', connected: false },
    { type: 'connected', connected: true },
  ])
  await adapter.dispose()
  expect(adapter.connected).toBe(false)
})
