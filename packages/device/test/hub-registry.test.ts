import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { CreateHubLikeParams, HubLikeEvent, ReconnectingDeviceHub } from '@kumiai/hub-client'
import { HubStoreChangedError } from '@kumiai/hub-client'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubRegistry } from '../src/hub-registry.js'
import { canonicalHubURL } from '../src/hub-url.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

test.each(['http://example.com', 'ftp://localhost', 'file:///tmp/x'])(
  'refuses insecure hub %s',
  (url) => {
    expect(() => canonicalHubURL(url)).toThrow()
  },
)
test.each(['http://localhost', 'http://127.2.3.4', 'http://[::1]', 'https://example.com'])(
  'accepts hub %s',
  (url) => {
    expect(canonicalHubURL(url)).toBe(new URL(url).toString())
  },
)

test('leases dial through newest live owner, release once and revoke retained capabilities', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const events = new EventEmitter<{ status: HubLikeEvent }>()
  const dispose = vi.fn(async () => {})
  let dialer: CreateHubLikeParams | undefined
  const create = vi.fn((p: CreateHubLikeParams): ReconnectingDeviceHub => {
    dialer = p
    return {
      ...local,
      events,
      chain: {
        audience: 'did:key:hub',
        register: async () => {
          throw new Error('Unexpected register')
        },
        bind: async () => {
          throw new Error('Unexpected bind')
        },
        prove: async () => {
          throw new Error('Unexpected prove')
        },
        info: async () => {
          throw new Error('Unexpected info')
        },
        control: async () => {
          throw new Error('Unexpected control')
        },
      },
      connected: true,
      connectionGate: { expectedStoreID: 'store', ready: async () => {}, drained: async () => {} },
      pinStoreID: () => {},
      retryNow: async () => true,
      dispose,
    }
  })
  const registry = createHubRegistry({ create })
  const firstDial = vi.fn()
  const secondDial = vi.fn()
  const firstDenied = vi.fn(async () => false)
  const secondDenied = vi.fn(async () => true)
  const base = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
  }
  const a = registry.acquire({ ...base, createClient: firstDial, onAccessDenied: firstDenied })
  const b = registry.acquire({ ...base, createClient: secondDial, onAccessDenied: secondDenied })
  expect(create).toHaveBeenCalledTimes(1)
  expect(a.chain).toBe(a.chain)
  expect(a.connectionGate).toBe(a.connectionGate)
  expect(a.chain).not.toBe(b.chain)
  const chain = a.chain
  const gate = a.connectionGate
  const seen = vi.fn()
  a.events?.on('status', seen)
  const receive = a.receive({ subscriberDID: 'reader' })
  const next = receive[Symbol.asyncIterator]().next()
  await a.dispose()
  await a.dispose()
  expect(dispose).not.toHaveBeenCalled()
  expect(await next).toMatchObject({ done: true })
  b.events?.on('status', () => {
    throw new Error('Listener failed')
  })
  await expect(events.emit('status', { type: 'connected' })).resolves.toBeUndefined()
  expect(seen).not.toHaveBeenCalled()
  await expect(chain?.info({ chainID: 'chain' })).rejects.toThrow('disposed')
  await expect(gate?.ready()).rejects.toThrow('disposed')
  await expect(gate?.drained()).rejects.toThrow('disposed')
  await expect(a.info?.()).rejects.toThrow('disposed')
  await expect(
    a.publish({ senderDID: 'writer', topicID: 'topic', payload: new Uint8Array([1]) }),
  ).rejects.toThrow('disposed')
  await expect(a.fetchTopic({ subscriberDID: 'reader', topicID: 'topic' })).rejects.toThrow(
    'disposed',
  )
  await expect(a.subscribe({ subscriberDID: 'reader', topicID: 'topic' })).rejects.toThrow(
    'disposed',
  )
  await expect(a.unsubscribe?.({ subscriberDID: 'reader', topicID: 'topic' })).rejects.toThrow(
    'disposed',
  )
  expect(() => a.pinStoreID('store')).toThrow('disposed')
  await expect(a.retryNow()).rejects.toThrow('disposed')
  expect(() => a.receive({ subscriberDID: 'reader' })).toThrow('disposed')
  await dialer?.createClient(new AbortController().signal)
  expect(firstDial).not.toHaveBeenCalled()
  expect(secondDial).toHaveBeenCalledTimes(1)
  expect(await dialer?.onAccessDenied?.()).toBe(true)
  await b.dispose()
  expect(dispose).toHaveBeenCalledTimes(1)
})

test('store conflicts are refused and a failed adapter is evicted', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const events = new EventEmitter<{ status: HubLikeEvent }>()
  let pin: string | undefined
  const create = vi.fn(
    (): ReconnectingDeviceHub => ({
      ...local,
      events,
      connected: false,
      pinStoreID: (id) => {
        if (pin != null && id !== pin) throw new Error('conflicting store')
        pin = id
      },
      retryNow: async () => true,
      dispose: async () => {},
    }),
  )
  const registry = createHubRegistry({ create })
  const base = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
    createClient: vi.fn(),
  }
  const a = registry.acquire({ ...base, hubStoreID: 'store' })
  expect(() => registry.acquire({ ...base, hubStoreID: 'different' })).toThrow('conflicting')
  events.emit('status', {
    type: 'disconnected',
    error: new HubStoreChangedError({ expectedStoreID: 'store', observedStoreID: 'other' }),
  })
  const b = registry.acquire(base)
  expect(create).toHaveBeenCalledTimes(2)
  await a.dispose()
  await b.dispose()
})

test('long and short DIDs share a registry entry', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const create = vi.fn(
    (): ReconnectingDeviceHub => ({
      ...local,
      connected: false,
      pinStoreID: () => {},
      retryNow: async () => true,
      dispose: async () => {},
    }),
  )
  const registry = createHubRegistry({ create })
  const leases = [identity.id, identity.longForm].map((localDID) =>
    registry.acquire({
      localDID,
      hubURL: 'https://hub.example',
      runtime: createRuntime(),
      createClient: vi.fn(),
    }),
  )
  expect(create).toHaveBeenCalledTimes(1)
  await Promise.all(leases.map((lease) => lease.dispose()))
})

test('releasing an older lease leaves the replacement subscription alive', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const registry = createHubRegistry({
    create: () => ({
      ...local,
      connected: true,
      pinStoreID: () => {},
      retryNow: async () => true,
      dispose: async () => {},
    }),
  })
  const base = {
    localDID: 'did:key:z6MkDevice',
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    createClient: vi.fn(),
  }
  const a = registry.acquire(base)
  const b = registry.acquire(base)
  const member = { subscriberDID: 'reader', topicID: 'topic' }
  await a.subscribe(member)
  await b.subscribe(member)
  await a.dispose()
  expect(await b.fetchTopic(member)).toMatchObject({ messages: [] })
  await b.dispose()
})
