import { RequestError, RequestTimeoutError } from '@enkaku/client'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { ReconnectingDeviceHub } from '@kumiai/hub-client'
import { NodeUnknownError } from '@kumiai/hub-protocol'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { HubChainsUnsupportedError } from '../src/errors.js'
import { createDeviceHubConnections } from '../src/hub-connections.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

async function fixture(error: unknown) {
  const identity = await randomDeviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const fail = async () => {
    throw error
  }
  const hub: ReconnectingDeviceHub = {
    ...createLocalLogHub({ store: (await storage.group(storage.base, 'chains')).localLog }),
    connected: true,
    chain: {
      audience: identity.id,
      register: fail,
      bind: fail,
      prove: fail,
      info: fail,
      control: fail,
    },
    pinStoreID: () => {},
    reconnect: async () => true,
    retryNow: async () => true,
    dispose: async () => {},
  }
  const connections = createDeviceHubConnections({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
  })
  return { hub, connections }
}

test.each([new Error('connection lost'), new RequestTimeoutError('chain/info', 10)])(
  'chain preflight preserves transport errors: %s',
  async (error) => {
    const { hub, connections } = await fixture(error)
    await expect(
      connections.checkChains('https://hub.example/', hub, new AbortController().signal),
    ).rejects.toBe(error)
    await connections.dispose()
  },
)

test('chain preflight preserves abort and recognises an answered failure', async () => {
  const answered = new RequestError({ code: 'INTERNAL_ERROR', message: 'unsupported' })
  const { hub, connections } = await fixture(answered)
  await expect(
    connections.checkChains('https://hub.example/', hub, new AbortController().signal),
  ).rejects.toBeInstanceOf(HubChainsUnsupportedError)
  const controller = new AbortController()
  const reason = new Error('cancelled')
  controller.abort(reason)
  await expect(
    connections.checkChains('https://hub.example/', hub, controller.signal),
  ).rejects.toBe(reason)
  await connections.dispose()
})

test('an answered unknown chain proves support', async () => {
  const { hub, connections } = await fixture(new NodeUnknownError())
  await expect(
    connections.checkChains('https://hub.example/', hub, new AbortController().signal),
  ).resolves.toBeUndefined()
  await connections.dispose()
})
