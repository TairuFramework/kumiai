import { createDevice, createHubRegistry, type DeviceProtocols } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test.each([
  { count: 1, limit: 33 },
  { count: 3, limit: 41 },
])(
  'a restarted device asks the hub at most $limit times for an anchored group with $count protocols',
  async ({ count, limit }) => {
    const wire = wireFixture(cleanup, { authorize: () => true })
    const names = Array.from({ length: count }, (_, index) => `app${index}`)
    const protocols: DeviceProtocols = Object.fromEntries(
      names.map((name) => [name, { note: { type: 'event', retain: 'log' } }]),
    )
    const identity = await deviceIdentity()
    const world = createMemoryDeviceWorld()
    const open = async () => {
      const device = await createDevice({
        identity,
        storage: await world.open(),
        protocols,
        handlers: () => Object.fromEntries(names.map((name) => [name, { note: async () => {} }])),
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
          signController: async () => null,
        },
        hubs: createHubRegistry({
          create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
        }),
        createHubTransport: () => wire.openTransport(),
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const openBefore = wire.openTransports.size
    const first = await open()
    const { id } = await first.createGroup({ hub: 'https://hub.example/', anchored: true })
    await vi.waitFor(() => expect(first.group(id)?.health().activation).toBe('active'), 20_000)
    await first.dispose()
    await vi.waitFor(() => expect(wire.openTransports.size).toBe(openBefore), 20_000)
    wire.requests.length = 0
    const restarted = await open()
    await vi.waitFor(() => {
      expect(restarted.group(id)?.health().activation).toBe('active')
      const fetches = wire.requests.filter((procedure) => procedure === 'hub/v1/topic/fetch')
      expect(fetches).toHaveLength(3 + count)
    }, 20_000)
    expect(wire.requests.length).toBeLessThanOrEqual(limit)
  },
  60_000,
)

test.each([
  { selection: 'omitted', selected: 3, limit: 41 },
  { selection: 'all', selected: 3, limit: 41 },
  { selection: 'subset', selected: 1, limit: 33 },
  { selection: 'empty', selected: 0, limit: 29 },
])(
  'startup requests with $selection services keep the existing bounds',
  async ({ selection, selected, limit }) => {
    const wire = wireFixture(cleanup, { authorize: () => true })
    const identity = await deviceIdentity()
    const world = createMemoryDeviceWorld()
    const names = ['app0', 'app1', 'app2']
    const protocols: DeviceProtocols = Object.fromEntries(
      names.map((name) => [name, { note: { type: 'event', retain: 'log' } }]),
    )
    const serve = vi.fn(() => ({ dispose: async () => {} }))
    const open = async () => {
      const device = await createDevice({
        identity,
        storage: await world.open(),
        protocols,
        handlers: () => Object.fromEntries(names.map((name) => [name, { note: async () => {} }])),
        tunnels: selection === 'subset' || selection === 'empty' ? { excluded: { serve } } : {},
        servicesFor:
          selection === 'omitted'
            ? undefined
            : () => ({ protocols: names.slice(0, selected), tunnels: [] }),
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
          signController: async () => null,
        },
        hubs: createHubRegistry({
          create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
        }),
        createHubTransport: () => wire.openTransport(),
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const first = await open()
    const { id } = await first.createGroup({ hub: 'https://hub.example/', anchored: true })
    await vi.waitFor(() => expect(first.group(id)?.health().activation).toBe('active'), 20_000)
    await first.dispose()
    await vi.waitFor(() => expect(wire.openTransports.size).toBe(0), 20_000)
    wire.requests.length = 0
    const restarted = await open()
    await vi.waitFor(() => {
      expect(restarted.group(id)?.health().activation).toBe('active')
      expect(wire.requests.filter((procedure) => procedure === 'hub/v1/topic/fetch')).toHaveLength(
        3 + selected,
      )
    }, 20_000)
    expect(wire.requests.length).toBeLessThanOrEqual(limit)
    expect(wire.subscribers.size).toBe(4 + selected)
    expect(serve).not.toHaveBeenCalled()
  },
  60_000,
)
