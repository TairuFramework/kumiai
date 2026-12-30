import { ConnectionError, RequestError, RequestTimeoutError } from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { CreateAuthenticatedHubLikeParams, ReconnectingDeviceHub } from '@kumiai/hub-client'
import { HubErrors, NodeUnknownError } from '@kumiai/hub-protocol'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { HubChainsUnsupportedError } from '../src/errors.js'
import { createDeviceHubConnections } from '../src/hub-connections.js'
import { createHubAddresses } from '../src/hub-url.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

const clientURL = new URL('./error.js?second-copy', import.meta.resolve('@enkaku/client'))
const second: typeof import('@enkaku/client') = await import(clientURL.href)
expect(second.RequestError).not.toBe(RequestError)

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

test.each([
  new Error('connection lost'),
  new ConnectionError({ code: 'EK08', data: { reason: 'CONNECTION_FAILED' } }),
  new RequestTimeoutError('chain/info', 10),
  new second.RequestTimeoutError('chain/info', 10),
  new second.ConnectionError({ code: 'EK08', data: { reason: 'CONNECTION_FAILED' } }),
  new RequestError(HTTPTransportErrors.params('HTTP_OUTCOME_UNKNOWN', { data: { status: 502 } })),
  new RequestError({ code: 'EK10', data: { reason: 'CLIENT_CLOSED' } }),
])('chain preflight preserves transport errors: %s', async (error) => {
  const { hub, connections } = await fixture(error)
  await expect(
    connections.checkChains({
      hubURL: 'https://hub.example/',
      lease: hub,
      signal: new AbortController().signal,
    }),
  ).rejects.toBe(error)
  await connections.dispose()
})

test.each([RequestError, second.RequestError])(
  'chain preflight preserves abort and recognises an answered failure',
  async (Reply) => {
    const answered = new Reply({
      code: 'EK01',
      data: { reason: 'HANDLER_FAILED' },
      message: 'unsupported',
    })
    const { hub, connections } = await fixture(answered)
    await expect(
      connections.checkChains({
        hubURL: 'https://hub.example/',
        lease: hub,
        signal: new AbortController().signal,
      }),
    ).rejects.toBeInstanceOf(HubChainsUnsupportedError)
    const controller = new AbortController()
    const reason = new Error('cancelled')
    controller.abort(reason)
    await expect(
      connections.checkChains({
        hubURL: 'https://hub.example/',
        lease: hub,
        signal: controller.signal,
      }),
    ).rejects.toBe(reason)
    await connections.dispose()
  },
)

test.each([new NodeUnknownError(), new RequestError(HubErrors.params('NODE_UNKNOWN'))])(
  'an answered unknown chain proves support: %s',
  async (error) => {
    const { hub, connections } = await fixture(error)
    await expect(
      connections.checkChains({
        hubURL: 'https://hub.example/',
        lease: hub,
        signal: new AbortController().signal,
      }),
    ).resolves.toBeUndefined()
    await connections.dispose()
  },
)

test.each([true, false])(
  'candidate preference follows valid stored hints with a known identity: %s',
  async (known) => {
    const identity = await randomDeviceIdentity()
    const storage = await createMemoryDeviceWorld().open()
    const records = (await storage.device(storage.base)).hubs
    const hubURL = 'https://hub.example/'
    if (known) await records.setServerDID({ hubURL, expected: null, serverDID: identity.id })
    await records.setAddress({ hubURL, address: 'https://work.example/' })
    let list = ['https://home.example/', 'https://work.example/']
    let adapter: CreateAuthenticatedHubLikeParams | undefined
    const local = createLocalLogHub({
      store: (await storage.group(storage.base, 'addresses')).localLog,
    })
    const connections = createDeviceHubConnections({
      identity,
      storage,
      runtime: createRuntime({
        fetch: async () => Response.json({ did: identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      addresses: createHubAddresses({ resolveHubURL: () => list }),
      hubs: {
        acquire: (params) => {
          if (params.authenticatedHub == null) throw new Error('Expected authenticated hub')
          adapter = params
          return {
            ...local,
            connected: false,
            pinStoreID: () => {},
            reconnect: async () => true,
            retryNow: async () => true,
            dispose: async () => {},
          }
        },
      },
    })
    const signal = new AbortController().signal
    const input = { user: {}, hubURL, signal, resolveDID: true, onStatus: () => {} }
    const first = await connections.acquire(input)
    const second = await connections.acquire(input)
    expect(second).toBe(first)
    if (adapter == null) throw new Error('Missing adapter')
    const auth = adapter.authenticatedHub
    await auth.resolveHubDID?.(signal)
    expect((await auth.candidates?.(signal))?.map((c) => c.address)).toEqual(
      known ? ['https://work.example/', 'https://home.example/'] : ['https://home.example/'],
    )
    list = ['https://home.example/']
    expect((await auth.candidates?.(signal))?.map((c) => c.address)).toEqual(list)
    auth.onCandidate?.('https://home.example/')
    await expect.poll(() => records.getAddress(hubURL)).toBe('https://home.example/')
    await connections.dispose()
  },
)

test('disposal during storage lookup cannot create a late lease', async () => {
  const identity = await randomDeviceIdentity()
  const base = await createMemoryDeviceWorld().open()
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const storage = {
    ...base,
    device: async (scope: typeof base.base) => {
      const port = await base.device(scope)
      return {
        ...port,
        hubs: {
          ...port.hubs,
          getServerDID: async () => {
            started.resolve()
            await held.promise
            return identity.id
          },
        },
      }
    },
  }
  const acquire = vi.fn(() => {
    throw new Error('Unexpected lease')
  })
  const connections = createDeviceHubConnections({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    hubs: { acquire },
  })
  const pending = connections.acquire({
    user: {},
    hubURL: 'https://hub.example/',
    signal: new AbortController().signal,
    onStatus: () => {},
  })
  await started.promise
  await connections.dispose()
  held.resolve()
  await expect(pending).rejects.toThrow()
  expect(acquire).not.toHaveBeenCalled()
})

test('an unmapped single address keeps the legacy adapter path', async () => {
  const identity = await randomDeviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const hubURL = 'https://hub.example/'
  await (await storage.device(storage.base)).hubs.setServerDID({
    hubURL,
    expected: null,
    serverDID: identity.id,
  })
  const local = createLocalLogHub({ store: (await storage.group(storage.base, 'single')).localLog })
  let adapter: CreateAuthenticatedHubLikeParams | undefined
  const connections = createDeviceHubConnections({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    addresses: createHubAddresses(),
    hubs: {
      acquire: (params) => {
        if (params.authenticatedHub == null) throw new Error('Expected authenticated hub')
        adapter = params
        return {
          ...local,
          connected: false,
          pinStoreID: () => {},
          reconnect: async () => true,
          retryNow: async () => true,
          dispose: async () => {},
        }
      },
    },
  })
  await connections.acquire({
    user: {},
    hubURL,
    signal: new AbortController().signal,
    onStatus: () => {},
  })
  if (adapter == null) throw new Error('Missing adapter')
  expect(adapter.authenticatedHub.candidates).toBeUndefined()
  await connections.dispose()
})

test('an invalid stored address cannot regain preference through a candidate list', async () => {
  const identity = await randomDeviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const hubURL = 'https://hub.invalid/'
  const records = (await storage.device(storage.base)).hubs
  await records.setServerDID({ hubURL, expected: null, serverDID: identity.id })
  await records.setAddress({ hubURL, address: hubURL })
  let adapter: CreateAuthenticatedHubLikeParams | undefined
  const local = createLocalLogHub({
    store: (await storage.group(storage.base, 'invalid')).localLog,
  })
  const connections = createDeviceHubConnections({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    addresses: createHubAddresses({ resolveHubURL: () => [hubURL, 'https://work.example/relay'] }),
    hubs: {
      acquire: (params) => {
        if (params.authenticatedHub == null) throw new Error('Expected authenticated hub')
        adapter = params
        return {
          ...local,
          connected: false,
          pinStoreID: () => {},
          reconnect: async () => true,
          retryNow: async () => true,
          dispose: async () => {},
        }
      },
    },
  })
  try {
    await connections.acquire({
      user: {},
      hubURL,
      signal: new AbortController().signal,
      onStatus: () => {},
    })
    if (adapter == null) throw new Error('Missing adapter')
    const signal = new AbortController().signal
    await adapter.authenticatedHub.resolveHubDID?.(signal)
    expect(
      (await adapter.authenticatedHub.candidates?.(signal))?.map((candidate) => candidate.address),
    ).toEqual(['https://work.example/relay'])
  } finally {
    await connections.dispose()
  }
})

test('a lease lasts until its last user and the next one waits for its end', async () => {
  const identity = await randomDeviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await storage.group(storage.base, 'users')).localLog })
  const calls: Array<string> = []
  const closing = Promise.withResolvers<void>()
  const connections = createDeviceHubConnections({
    identity,
    storage,
    runtime: createRuntime(),
    protocols: {},
    handlers: () => ({}),
    hubs: {
      acquire: ({ hubURL }) => {
        calls.push(`open ${hubURL}`)
        return {
          ...local,
          connected: true,
          pinStoreID: () => {},
          reconnect: async () => true,
          retryNow: async () => true,
          dispose: async () => {
            calls.push(`close ${hubURL}`)
            await closing.promise
            calls.push(`closed ${hubURL}`)
          },
        }
      },
    },
  })
  const hubURL = 'https://hub.example/'
  const otherURL = 'https://other.example/'
  const [first, second, third] = [{}, {}, {}]
  const cancelled = new AbortController()
  const acquire = (user: object, url = hubURL, signal = new AbortController().signal) =>
    connections.acquire({
      user,
      hubURL: url,
      signal,
      onStatus: () => {},
    })
  const lease = await acquire(first)
  expect(await acquire(second)).toBe(lease)
  connections.setUses('group', [hubURL])
  connections.setUses(first, [])
  connections.setUses(second, [])
  expect(await acquire(first)).toBe(lease)
  connections.setUses('group', [])
  connections.setUses(first, [])
  connections.setUses(first, [])
  const next = acquire(third)
  await acquire({}, otherURL)
  const stopped = expect(acquire({}, hubURL, cancelled.signal)).rejects.toThrow('stopped')
  cancelled.abort(new Error('stopped'))
  await stopped
  await connections.retry()
  expect(calls).toEqual([`open ${hubURL}`, `close ${hubURL}`, `open ${otherURL}`])
  closing.resolve()
  expect(await next).not.toBe(lease)
  expect(calls.slice(3)).toEqual([`closed ${hubURL}`, `open ${hubURL}`])
  await connections.dispose()
  expect(calls.filter((call) => call === `close ${hubURL}`)).toHaveLength(2)
})
