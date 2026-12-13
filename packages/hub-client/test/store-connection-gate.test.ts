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
  const receives = vi.spyOn(client, 'createChannel')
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
  await relay.store.subscribe({ subscriberDID: identity.id, topicID: 'topic' })
  const journalBefore = await relay.store.fetchTopic({
    subscriberDID: identity.id,
    topicID: 'topic',
    limit: 10,
  })
  await expect(
    adapter.publish({ senderDID: identity.id, topicID: 'topic', payload: new Uint8Array(), proof }),
  ).rejects.toMatchObject({
    expectedStoreID: 'another-store',
    observedStoreID: await relay.store.storeID(),
  })
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  await expect(adapter.retryNow()).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(receives.mock.calls.length + proof.mock.calls.length).toBe(0)
  expect(creations).toBe(1)
  expect(
    await relay.store.fetchTopic({ subscriberDID: identity.id, topicID: 'topic', limit: 10 }),
  ).toEqual(journalBefore)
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
  const journalBefore = await relay.store.fetchTopic(topic)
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
  const journalAfter = await relay.store.fetchTopic(topic)
  expect(journalAfter).toEqual(journalBefore)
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
  const request = vi.spyOn(old, 'request')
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
  held.resolve()
  await rejected
  const oldGenerationDispatches = request.mock.calls.filter(
    ([procedure]) => procedure === 'hub/v1/publish',
  )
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
  const proof = vi.fn(async () => {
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
  held.resolve()
  expect(await mismatch.promise).toBeInstanceOf(HubStoreChangedError)
  await expect(adapter.connectionGate?.ready()).rejects.toBeInstanceOf(HubStoreChangedError)
  await adapter.connectionGate?.drained()
  expect(calls).toEqual(['hub/v1/info'])
  expect(proof).not.toHaveBeenCalled()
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
