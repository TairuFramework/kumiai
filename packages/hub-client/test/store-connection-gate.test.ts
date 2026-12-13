import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createSharedHub } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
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
  const relay = await startTestRelay()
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
  const relay = await startTestRelay()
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
  const relay = await startTestRelay()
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
  const relay = await startTestRelay()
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
  const draining = adapter.connectionGate?.drained().then(() => {
    drained = true
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(drained).toBe(false)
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
  const relay = await startTestRelay({ signReply: true })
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
  await adapter.subscribe({ subscriberDID: identity.id, topicID: 'B'.repeat(43), proof })
  const paceCount = pacer.acquire.mock.calls.length
  const chain = adapter.chain?.info({ chainID: 'A'.repeat(43) }).catch(() => {})
  expect(calls).toEqual(['info'])
  expect(proof).not.toHaveBeenCalled()
  expect(pacer.acquire).toHaveBeenCalledTimes(paceCount)
  let drained = false
  const draining = adapter.connectionGate?.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  checking = false
  held.resolve()
  await replayStarted.promise
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(drained).toBe(false)
  let replayDrained = false
  const replayDraining = adapter.connectionGate?.drained().then(() => {
    replayDrained = true
  })
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(replayDrained).toBe(false)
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
  const first = await startTestRelay({ identity })
  const replacement = await startTestRelay({ identity })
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
  const relay = await startTestRelay()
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
    const relay = await startTestRelay()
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
    const relay = await startTestRelay()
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
    const draining = adapter.connectionGate?.drained().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    try {
      expect(drained).toBe(false)
    } finally {
      held.resolve()
      await rejected
    }
    await rejected
    await draining
    expect(drained).toBe(true)
    expect(requests.mock.calls.map(([procedure]) => procedure)).toEqual(['hub/v1/info'])
  })
}

for (const suspension of ['pacer', 'proof'] as const) {
  test(`subscription drain waits for held replay ${suspension} work`, async () => {
    const relay = await startTestRelay()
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
    const draining = topics.drained().then(() => {
      drained = true
    })
    await new Promise((resolve) => setTimeout(resolve, 10))
    try {
      expect(drained).toBe(false)
    } finally {
      held.resolve()
      await rejected
    }
    await rejected
    await draining
    expect(drained).toBe(true)
    expect(requests.mock.calls).toEqual([])
  })
}

test('late identity transport success cannot expose a superseded client', async () => {
  const relay = await startTestRelay()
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
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info'])
  expect(clients).toHaveLength(2)
  secondHeld.resolve()
  await adapter.retryNow()
  await adapter.connectionGate?.ready()
  expect(calls).toEqual(['0:hub/v1/info', '1:hub/v1/info', '1:receive'])
})

for (const suspension of ['pacer', 'proof'] as const) {
  test(`replacement identity gates queued subscription ${suspension} continuations`, async () => {
    const relay = await startTestRelay()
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
    await new Promise((resolve) => setTimeout(resolve, 10))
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
