import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { ReconnectingDeviceHub } from '@kumiai/hub-client'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubRegistry } from '../src/hub-registry.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

test('leases share a replacement and reject after release', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await storage.group(storage.base, 'group')).localLog })
  const held = Promise.withResolvers<boolean>()
  const reconnect = vi.fn(() => held.promise)
  const hub: ReconnectingDeviceHub = {
    ...local,
    connected: true,
    pinStoreID: () => {},
    retryNow: async () => true,
    reconnect,
    dispose: async () => {},
  }
  const registry = createHubRegistry({ create: () => hub })
  const params = {
    runtime: createRuntime(),
    hubURL: 'https://hub.example',
    localDID: 'did:key:z6MkDevice',
    createClient: async () => {
      throw new Error('Unexpected dial')
    },
  }
  const first = registry.acquire(params)
  const second = registry.acquire(params)
  const a = first.reconnect()
  const b = second.reconnect()
  await Promise.resolve()
  expect(reconnect).toHaveBeenCalledTimes(1)
  await first.dispose()
  held.resolve(true)
  await expect(a).resolves.toBe(true)
  await expect(b).resolves.toBe(true)
  await expect(first.reconnect()).rejects.toThrow('disposed')
  expect(second.connected).toBe(true)
  await second.dispose()
}, 30_000)
