import { randomIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createHubLike } from '@kumiai/hub-client'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createDevice } from '../src/device.js'
import { createHubRegistry, type HubRegistry } from '../src/hub-registry.js'

const hubURL = 'https://hub.example/'
const invalid = [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 31]

async function timeoutOfDevice(requestTimeoutMs?: number): Promise<number | undefined> {
  const identity = await randomDeviceIdentity()
  const registry = createHubRegistry()
  const seen = defer<number | undefined>()
  const hubs: HubRegistry = {
    acquire: (params) => {
      seen.resolve(params.authenticatedHub?.requestTimeoutMs)
      return registry.acquire(params)
    },
  }
  const device = await createDevice({
    identity,
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime({
      fetch: async () => Response.json({ did: identity.id, protocols: {} }),
    }),
    createHubTransport: () => {
      throw new TypeError('offline')
    },
    protocols: {},
    handlers: () => ({}),
    hubs,
    requestTimeoutMs,
  })
  void device.createGroup({ hub: hubURL, anchored: false }).catch(() => {})
  const requestTimeout = await seen.promise
  await device.dispose()
  return requestTimeout
}

test.each([
  [undefined, 120_000],
  [5000, 5000],
])('a device given the request timeout %s passes %s to its hubs', async (given, passed) => {
  expect(await timeoutOfDevice(given)).toBe(passed)
})

type RegistryTimeouts = { option?: number; lease?: number; used: number }
test.each<RegistryTimeouts>([
  { used: 120_000 },
  { lease: 5000, used: 5000 },
  { option: 7000, used: 7000 },
  { option: 7000, lease: 5000, used: 7000 },
])(
  'a registry with $option and a lease with $lease uses $used',
  async ({ option, lease, used }) => {
    const identity = randomIdentity()
    let seen: number | undefined
    const registry = createHubRegistry({
      requestTimeoutMs: option,
      create: (params) => {
        seen = params.authenticatedHub?.requestTimeoutMs
        return createHubLike(params)
      },
    })
    const hub = registry.acquire({
      hubURL,
      runtime: createRuntime(),
      localDID: identity.id,
      authenticatedHub: {
        identity,
        getHubDID: () => identity.id,
        createTransport: () => {
          throw new TypeError('offline')
        },
        requestTimeoutMs: lease,
      },
    })
    await hub.dispose()
    expect(seen).toBe(used)
  },
)

test.each(invalid)('a request timeout of %s is refused', async (requestTimeoutMs) => {
  expect(() => createHubRegistry({ requestTimeoutMs })).toThrow(
    expect.objectContaining({ reason: 'HUB_TIMEOUT_INVALID', category: 'invalid' }),
  )
  await expect(timeoutOfDevice(requestTimeoutMs)).rejects.toMatchObject({
    reason: 'HUB_TIMEOUT_INVALID',
  })
})
