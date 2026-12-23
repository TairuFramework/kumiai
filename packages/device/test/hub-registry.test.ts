import { nobleCrypto } from '@kokuin/crypto'
import { createMultiKeyIdentity } from '@kokuin/token'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type {
  CreateAuthenticatedHubLikeParams,
  CreateHubLikeParams,
  HubLikeEvent,
  ReconnectingDeviceHub,
} from '@kumiai/hub-client'
import { createHubLike } from '@kumiai/hub-client'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubRegistry } from '../src/hub-registry.js'
import { canonicalHubURL, createHubAddresses } from '../src/hub-url.js'
import { createLocalLogHub } from '../src/local-log-hub.js'

test.each([
  'https://user@hub.example',
  'https://:password@hub.example',
  'http://example.com',
  'ftp://localhost',
  'file:///tmp/x',
])('refuses insecure hub %s', (url) => {
  expect(() => canonicalHubURL(url)).toThrow()
})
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
  const create = vi.fn(
    (p: CreateHubLikeParams | CreateAuthenticatedHubLikeParams): ReconnectingDeviceHub => {
      if (p.createClient == null) throw new Error('Expected client')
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
        connectionGate: {
          expectedStoreID: 'store',
          ready: async () => {},
          drained: async () => {},
        },
        pinStoreID: () => {},
        reconnect: async () => true,
        retryNow: async () => true,
        dispose,
      }
    },
  )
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
  expect(a.connected).toBe(false)
  expect(a.chain).toBeUndefined()
  expect(a.connectionGate).toBeUndefined()
  expect(a.events).toBeDefined()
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
  expect(await dialer?.onAccessDenied?.({ refusedDID: 'did:key:refused' })).toBe(true)
  expect(secondDenied).toHaveBeenCalledWith({ refusedDID: 'did:key:refused' })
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
      reconnect: async () => true,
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
    error: new Error('terminal'),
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
      reconnect: async () => true,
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
  expect(leases[0]?.events).toBeUndefined()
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
      reconnect: async () => true,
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

test('canonical URLs discard fragments', () => {
  expect(canonicalHubURL('https://hub.example/#fragment')).toBe('https://hub.example/')
})

test.each([false, true])('new dialing waits for disposal, including failure %s', async (fail) => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const closing = Promise.withResolvers<void>()
  const adapters: Array<CreateHubLikeParams> = []
  const registry = createHubRegistry({
    create: (p) => {
      if (p.createClient == null) throw new Error('Expected client')
      adapters.push(p)
      return {
        ...local,
        connected: false,
        pinStoreID: () => {},
        reconnect: async () => true,
        retryNow: async () => true,
        dispose: () => closing.promise,
      }
    },
  })
  const dial = vi.fn()
  const base = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
    createClient: dial,
  }
  const a = registry.acquire(base)
  const released = a.dispose().catch(() => {})
  const b = registry.acquire(base)
  const controller = new AbortController()
  const cancelled = adapters[1]?.createClient(controller.signal)
  controller.abort(new Error('cancelled'))
  await expect(cancelled).rejects.toThrow('cancelled')
  const pending = adapters[1]?.createClient(new AbortController().signal)
  await Promise.resolve()
  expect(dial).not.toHaveBeenCalled()
  if (fail) closing.reject(new Error('close failed'))
  else closing.resolve()
  await released
  await pending
  expect(dial).toHaveBeenCalledTimes(1)
  await b.dispose().catch(() => {})
})

test('failed and unsubscribed bindings are forgotten', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const unsubscribe = vi.fn(async () => {})
  let fail = true
  const registry = createHubRegistry({
    create: () => ({
      ...local,
      connected: true,
      subscribe: async () => {
        if (fail) throw new Error('failed')
      },
      unsubscribe,
      pinStoreID: () => {},
      reconnect: async () => true,
      retryNow: async () => true,
      dispose: async () => {},
    }),
  })
  const lease = registry.acquire({
    localDID: 'did:key:z6MkDevice',
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    createClient: vi.fn(),
  })
  const member = { subscriberDID: 'reader', topicID: 'topic' }
  await expect(lease.subscribe(member)).rejects.toThrow('failed')
  await lease.unsubscribe?.(member)
  expect(unsubscribe).not.toHaveBeenCalled()
  fail = false
  await lease.subscribe(member)
  await lease.unsubscribe?.(member)
  await lease.unsubscribe?.(member)
  expect(unsubscribe).toHaveBeenCalledTimes(1)
  await lease.dispose()
})

test('successive releases retain the oldest disposal barrier', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const closing = Promise.withResolvers<void>()
  const adapters: Array<CreateHubLikeParams> = []
  const registry = createHubRegistry({
    create: (p) => {
      if (p.createClient == null) throw new Error('Expected client')
      adapters.push(p)
      const first = adapters.length === 1
      return {
        ...local,
        connected: false,
        pinStoreID: () => {},
        reconnect: async () => true,
        retryNow: async () => true,
        dispose: async () => {
          if (first) await closing.promise
        },
      }
    },
  })
  const dial = vi.fn()
  const base = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
    createClient: dial,
  }
  const a = registry.acquire(base)
  const released = a.dispose()
  const b = registry.acquire(base)
  await b.dispose()
  const c = registry.acquire(base)
  const pending = adapters[2]?.createClient(new AbortController().signal)
  await Promise.resolve()
  expect(dial).not.toHaveBeenCalled()
  closing.resolve()
  await released
  await pending
  expect(dial).toHaveBeenCalledTimes(1)
  await c.dispose()
})

test('authenticated leases expose chain and use only live diallers', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  let captured: CreateAuthenticatedHubLikeParams | undefined
  const registry = createHubRegistry({
    create: (params) => {
      if (params.authenticatedHub == null) throw new Error('Expected authenticated lease')
      captured = params
      return createHubLike(params)
    },
  })
  const firstResolve = vi.fn(async () => identity.id)
  const secondResolve = vi.fn(async () => identity.id)
  const firstDID = vi.fn(() => identity.id)
  const secondDID = vi.fn(() => identity.id)
  const first = vi.fn()
  const second = vi.fn()
  const base = { hubURL: 'https://hub.example', runtime: createRuntime(), localDID: identity.id }
  const a = registry.acquire({
    ...base,
    authenticatedHub: {
      identity,
      crypto: nobleCrypto,
      getHubDID: firstDID,
      resolveHubDID: firstResolve,
      createTransport: first,
    },
  })
  expect(a.chain).toBeDefined()
  const b = registry.acquire({
    ...base,
    authenticatedHub: {
      identity,
      getHubDID: secondDID,
      resolveHubDID: secondResolve,
      createTransport: second,
    },
  })
  expect(() => registry.acquire({ ...base, createClient: vi.fn() })).toThrow('same form')
  captured?.authenticatedHub.getHubDID()
  await captured?.authenticatedHub.createTransport(new AbortController().signal)
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledTimes(1)
  expect(secondDID).toHaveBeenCalled()
  await captured?.authenticatedHub.resolveHubDID?.(new AbortController().signal)
  expect(secondResolve).toHaveBeenCalledTimes(1)
  expect(firstResolve).not.toHaveBeenCalled()
  await a.dispose()
  await captured?.authenticatedHub.resolveHubDID?.(new AbortController().signal)
  expect(secondResolve).toHaveBeenCalledTimes(2)
  await captured?.authenticatedHub.createTransport(new AbortController().signal)
  expect(first).not.toHaveBeenCalled()
  expect(second).toHaveBeenCalledTimes(2)
  expect(b.chain).toBeDefined()
  expect(captured?.authenticatedHub.crypto).toBe(nobleCrypto)
  const thirdDID = vi.fn(() => identity.id)
  const c = registry.acquire({
    ...base,
    authenticatedHub: { identity, getHubDID: thirdDID, createTransport: second },
  })
  await expect(
    captured?.authenticatedHub.resolveHubDID?.(new AbortController().signal),
  ).resolves.toBe(identity.id)
  expect(thirdDID).toHaveBeenCalledTimes(1)
  expect(secondResolve).toHaveBeenCalledTimes(2)
  await c.dispose()
  await b.dispose()
})

test('a stuck disposal permits a successor after five seconds', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const adapters: Array<CreateHubLikeParams> = []
  const registry = createHubRegistry({
    create: (p) => {
      if (p.createClient == null) throw new Error('Expected client')
      adapters.push(p)
      return {
        ...local,
        connected: false,
        pinStoreID: () => {},
        reconnect: async () => true,
        retryNow: async () => true,
        dispose: () => new Promise(() => {}),
      }
    },
  })
  vi.useFakeTimers()
  try {
    const dial = vi.fn()
    const base = {
      hubURL: 'https://hub.example',
      runtime: createRuntime(),
      localDID: 'did:key:z6MkDevice',
      createClient: dial,
    }
    const a = registry.acquire(base)
    void a.dispose()
    registry.acquire(base)
    const abandoned = new AbortController()
    const first = adapters[1]?.createClient(abandoned.signal)
    void Promise.resolve(first).catch(() => {})
    await vi.advanceTimersByTimeAsync(4000)
    abandoned.abort()
    const pending = adapters[1]?.createClient(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(999)
    expect(dial).not.toHaveBeenCalled()
    await vi.advanceTimersByTimeAsync(1)
    expect(dial).toHaveBeenCalledTimes(1)
    await pending
    const next = adapters[1]?.createClient(new AbortController().signal)
    await vi.advanceTimersByTimeAsync(0)
    expect(dial).toHaveBeenCalledTimes(2)
    await next
  } finally {
    vi.useRealTimers()
  }
})

test('private registry keys use stored canonical URLs and never mapped addresses', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  const mapping = vi.fn(() => 'http://10.0.0.2/')
  const create = vi.fn(
    (): ReconnectingDeviceHub => ({
      ...local,
      connected: false,
      pinStoreID: () => {},
      reconnect: async () => true,
      retryNow: async () => true,
      dispose: async () => {},
    }),
  )
  const registry = createHubRegistry({
    create,
    addresses: createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: mapping }),
  })
  const base = { localDID: 'did:key:z6MkDevice', runtime: createRuntime(), createClient: vi.fn() }
  expect(() =>
    createHubRegistry({ create }).acquire({ ...base, hubURL: 'http://hub.local' }),
  ).toThrow('HTTPS')
  const a = registry.acquire({ ...base, hubURL: 'http://hub.local#fragment' })
  const b = registry.acquire({ ...base, hubURL: 'http://hub.local/' })
  expect(create).toHaveBeenCalledTimes(1)
  const c = registry.acquire({ ...base, hubURL: 'http://other.local/' })
  expect(create).toHaveBeenCalledTimes(2)
  expect(mapping).not.toHaveBeenCalled()
  await Promise.all([a.dispose(), b.dispose(), c.dispose()])
})

test('an authenticated opening keeps its lease for identity, candidates and selection, and a denial goes to a live lease', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'opening')).localLog })
  let adapter: CreateAuthenticatedHubLikeParams | undefined
  const registry = createHubRegistry({
    create: (params) => {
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
  })
  const identity = await createMultiKeyIdentity({
    writeSeed: new Uint8Array(32).fill(7),
    authoritySeed: new Uint8Array(32).fill(8),
    agreementSeed: new Uint8Array(32).fill(9),
  })
  const held = Promise.withResolvers<string>()
  const selected = vi.fn()
  const denied = vi.fn(async () => false)
  const candidates = vi.fn(async () => [])
  const params = {
    hubURL: 'https://hub.example/',
    runtime: createRuntime(),
    localDID: identity.id,
    authenticatedHub: {
      identity,
      getHubDID: () => identity.id,
      resolveHubDID: () => held.promise,
      candidates,
      onCandidate: selected,
      createTransport: async () => {
        throw new Error('Unexpected dial')
      },
    },
    onAccessDenied: denied,
  }
  const first = registry.acquire(params)
  if (adapter == null) throw new Error('Missing adapter')
  const auth = adapter.authenticatedHub
  const signal = new AbortController().signal
  const resolving = auth.resolveHubDID?.(signal)
  const secondCandidates = vi.fn(async () => [])
  const secondDenied = vi.fn(async () => true)
  const second = registry.acquire({
    ...params,
    onAccessDenied: secondDenied,
    authenticatedHub: {
      ...params.authenticatedHub,
      candidates: secondCandidates,
    },
  })
  await first.dispose()
  held.resolve(identity.id)
  await resolving
  await auth.candidates?.(signal)
  auth.onCandidate?.('https://home.example/')
  expect(await adapter.onAccessDenied?.({ refusedDID: identity.id })).toBe(true)
  expect(candidates).toHaveBeenCalledOnce()
  expect(secondCandidates).not.toHaveBeenCalled()
  expect(selected).toHaveBeenCalledWith('https://home.example/')
  expect(denied).not.toHaveBeenCalled()
  expect(secondDenied).toHaveBeenCalledOnce()
  await auth.resolveHubDID?.(signal)
  await auth.candidates?.(signal)
  expect(secondCandidates).toHaveBeenCalledOnce()
  await second.dispose()
})

test('a denial after the opening lease was released reaches a live lease', async () => {
  const s = await createMemoryDeviceWorld().open()
  const local = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  let adapter: CreateHubLikeParams | undefined
  const registry = createHubRegistry({
    create: (p) => {
      if (p.createClient == null) throw new Error('Expected client')
      adapter = p
      return {
        ...local,
        connected: true,
        pinStoreID: () => {},
        reconnect: async () => true,
        retryNow: async () => true,
        dispose: async () => {},
      }
    },
  })
  const base = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
    createClient: vi.fn(),
  }
  const released = vi.fn(async () => false)
  const live = vi.fn(async () => true)
  const first = registry.acquire({ ...base, onAccessDenied: released })
  await adapter?.createClient(new AbortController().signal)
  registry.acquire({ ...base, onAccessDenied: live })
  await first.dispose()
  expect(await adapter?.onAccessDenied?.({ refusedDID: 'did:key:refused' })).toBe(true)
  expect(released).not.toHaveBeenCalled()
  expect(live).toHaveBeenCalledOnce()
})

test('a custom create may copy the authenticated params', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  let copied: CreateAuthenticatedHubLikeParams['authenticatedHub'] | undefined
  const registry = createHubRegistry({
    create: (params) => {
      if (params.authenticatedHub == null) throw new Error('Expected authenticated params')
      copied = { ...params.authenticatedHub }
      return createHubLike({ ...params, authenticatedHub: copied })
    },
  })
  const lease = registry.acquire({
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: 'did:key:z6MkDevice',
    authenticatedHub: {
      identity,
      getHubDID: () => 'did:key:z6MkHub',
      candidates: async () => [],
      createTransport: async () => {
        throw new Error('Unexpected dial')
      },
    },
  })
  expect(copied?.candidates).toBeTypeOf('function')
  await lease.dispose()
})
