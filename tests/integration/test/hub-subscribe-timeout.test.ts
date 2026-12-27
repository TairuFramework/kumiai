import { normalizeDID, randomIdentity } from '@kokuin/token'
import { createDevice, createHubRegistry } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createHubLike } from '@kumiai/hub-client'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

const pacer = { acquire: async () => {} }

function holdSubscribes(wire: ReturnType<typeof wireFixture>, did: string) {
  const subscribe = wire.store.subscribe.bind(wire.store)
  const release = Promise.withResolvers<void>()
  const attempts = new Map<string, Array<number>>()
  let holds = (_topicID: string, _attempt: number) => false
  wire.store.subscribe = async (params) => {
    if (normalizeDID(params.subscriberDID) === normalizeDID(did)) {
      const sent = attempts.get(params.topicID) ?? []
      attempts.set(params.topicID, [...sent, Date.now()])
      if (holds(params.topicID, sent.length + 1)) await release.promise
    }
    return await subscribe(params)
  }
  cleanup.push(async () => release.resolve())
  return {
    attempts,
    hold: (next: typeof holds) => {
      holds = next
    },
  }
}

function openHub(requestTimeoutMs: number) {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const identity = randomIdentity()
  const held = holdSubscribes(wire, identity.id)
  let connections = 0
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: identity.id,
    authenticatedHub: {
      identity,
      getHubDID: () => wire.identity.id,
      requestTimeoutMs,
      createTransport: () => {
        connections++
        return wire.openTransport()
      },
    },
    pacer,
    backoffBaseMs: 50,
    backoffMaxMs: 50,
    backoffJitter: 0,
  })
  cleanup.push(() => adapter.dispose())
  const subscribe = (topicID: string) => adapter.subscribe({ subscriberDID: identity.id, topicID })
  return { adapter, held, subscribe, connections: () => connections }
}

const first = 'A'.repeat(43)
const second = 'B'.repeat(43)

test('a hub that answers no subscribe of a new connection is not connected', async () => {
  const { adapter, held, subscribe, connections } = openHub(300)
  await subscribe(first)
  held.hold((_, attempt) => attempt <= 3)
  await expect(adapter.reconnect()).resolves.toBe(false)
  expect(adapter.connected).toBe(false)
  await vi.waitFor(() => expect(adapter.connected).toBe(true), { timeout: 10_000 })
  expect(held.attempts.get(first)).toHaveLength(4)
  expect(connections()).toBe(4)
}, 30_000)

test('a subscribe that the hub did not answer is repaired on the same connection', async () => {
  const { held, subscribe, connections } = openHub(300)
  await subscribe(first)
  held.hold((_, attempt) => attempt <= 2)
  await expect(subscribe(second)).rejects.toMatchObject({ reason: 'REQUEST_TIMEOUT' })
  await vi.waitFor(() => expect(held.attempts.get(second)).toHaveLength(3), { timeout: 10_000 })
  expect(connections()).toBe(1)
}, 30_000)

test('a group retries a silent subscribe without a second request beside it', async () => {
  const requestTimeoutMs = 500
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const identity = await deviceIdentity()
  const held = holdSubscribes(wire, identity.id)
  held.hold((_, attempt) => attempt <= 2)
  const device = await createDevice({
    identity,
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: () => wire.openTransport(),
    hubs: createHubRegistry({ create: (params) => createHubLike({ ...params, pacer }) }),
    requestTimeoutMs,
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: 'https://hub.example/', anchored: false })
  const answered = () => {
    expect(held.attempts.size).toBeGreaterThan(0)
    for (const sent of held.attempts.values()) expect(sent).toHaveLength(3)
  }
  await vi.waitFor(
    () => {
      expect(group.health().activation).toBe('active')
      answered()
    },
    { timeout: 20_000 },
  )
  for (const sent of held.attempts.values()) {
    for (const [index, at] of sent.slice(1).entries())
      expect(at - (sent[index] ?? 0)).toBeGreaterThan(requestTimeoutMs)
  }
  await new Promise((resolve) => setTimeout(resolve, 4 * requestTimeoutMs))
  answered()
}, 60_000)
