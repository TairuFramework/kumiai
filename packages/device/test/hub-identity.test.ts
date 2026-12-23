import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubStoreChangedError } from '@kumiai/hub-client'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubIdentityResolver, HubIdentityUnverifiedError } from '../src/hub-identity.js'
import { createHubAddresses, type HubAddresses } from '../src/hub-url.js'

const hubURL = 'https://hub.example/'
async function fixture(addresses?: HubAddresses) {
  const s = await createMemoryDeviceWorld().open()
  const records = (await s.device(s.base)).hubs
  let did = 'did:key:old'
  const fetch = vi.fn(async (_input: RequestInfo | URL, _init?: RequestInit) =>
    Response.json({ did, protocols: { relay: '/relay' } }),
  )
  const readStoreID = vi.fn(
    async (_params: { hubURL: string; serverDID: string; signal?: AbortSignal }) => 'store',
  )
  const onChanged = vi.fn()
  const resolver = createHubIdentityResolver({
    records: async () => records,
    addresses,
    runtime: createRuntime({ fetch }),
    readStoreID,
    onChanged,
  })
  return {
    resolver,
    records,
    fetch,
    readStoreID,
    onChanged,
    setDID: (next: string) => {
      did = next
    },
  }
}

test('resolve stores lookups, trusts existing records and leaves hints unstored', async () => {
  const f = await fixture()
  expect(await f.resolver.resolve({ hubURL, hint: 'hint' })).toBe('hint')
  expect(await f.records.getServerDID(hubURL)).toBeNull()
  expect(await f.resolver.resolve({ hubURL })).toBe('did:key:old')
  expect(await f.resolver.resolve({ hubURL, hint: 'other' })).toBe('did:key:old')
  expect(f.fetch).toHaveBeenCalledTimes(1)
  expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/relay')
  expect(await f.resolver.dialURL({ hubURL: 'https://hub.example/custom' })).toBe(
    'https://hub.example/custom',
  )
})

test('unchanged identity reads no store and emits no change', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  await f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'store' })
  expect(f.readStoreID).not.toHaveBeenCalled()
  expect(f.onChanged).not.toHaveBeenCalled()
})

test('store changes preserve the stored identity', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.setDID('did:key:new')
  await expect(
    f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'other' }),
  ).rejects.toBeInstanceOf(HubStoreChangedError)
  expect(await f.records.getServerDID(hubURL)).toBe('did:key:old')
  expect(f.onChanged).not.toHaveBeenCalled()
})

test('concurrent refreshes share only lookup and enforce each expected store', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.fetch.mockClear()
  f.setDID('did:key:new')
  const results = await Promise.allSettled([
    f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'store' }),
    f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'other' }),
  ])
  expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected'])
  expect(f.fetch).toHaveBeenCalledTimes(1)
  expect(f.onChanged).toHaveBeenCalledTimes(1)
})

test('a compare-and-set winner must pass the caller store check', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.setDID('did:key:new')
  f.readStoreID.mockImplementation(async ({ serverDID }: { serverDID: string }) => {
    if (serverDID === 'did:key:new') {
      await f.records.setServerDID({ hubURL, expected: 'did:key:old', serverDID: 'did:key:winner' })
      return 'store'
    }
    return 'other'
  })
  await expect(
    f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'store' }),
  ).rejects.toBeInstanceOf(HubStoreChangedError)
})

test('a refused cached DID bypasses the lookup interval', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.setDID('did:key:new')
  expect(
    await f.resolver.refresh({ hubURL, refusedDID: 'unrelated', expectedStoreID: 'store' }),
  ).toBe('did:key:old')
  expect(f.fetch).toHaveBeenCalledTimes(1)
  expect(
    await f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'store' }),
  ).toBe('did:key:new')
  expect(f.fetch).toHaveBeenCalledTimes(2)
})

test('unreadable info falls back for dial and refresh, while resolve rejects', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.fetch.mockRejectedValue(new Error('offline'))
  expect(
    await f.resolver.refresh({ hubURL, refusedDID: 'did:key:old', expectedStoreID: 'store' }),
  ).toBe('did:key:old')
  expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/relay')
  await expect(f.resolver.resolve({ hubURL: 'https://other.example' })).rejects.toMatchObject({
    reason: 'HUB_UNREACHABLE',
    cause: { message: 'offline' },
  })
})

test('a relay address that leaves HTTPS is refused', async () => {
  const s = await createMemoryDeviceWorld().open()
  const records = (await s.device(s.base)).hubs
  const resolver = createHubIdentityResolver({
    records: async () => records,
    runtime: createRuntime({
      fetch: async () =>
        Response.json({ did: 'did:key:hub', protocols: { relay: 'http://relay.example/' } }),
    }),
    readStoreID: async () => 'store',
  })
  await expect(resolver.dialURL({ hubURL })).rejects.toThrow('http://relay.example')
})

test('relay must share the hub origin', async () => {
  const f = await fixture()
  f.fetch.mockImplementation(async () =>
    Response.json({ did: 'did:key:hub', protocols: { relay: 'https://other.example/relay' } }),
  )
  await expect(f.resolver.dialURL({ hubURL })).rejects.toThrow('https://hub.example')
  await expect(f.resolver.dialURL({ hubURL })).rejects.toThrow('https://other.example')
})

test('two devices retain one stored URL while looking up different dialled origins', async () => {
  const storedURL = 'http://127.0.0.1:7439/'
  for (const host of ['192.168.1.2', '10.0.0.3']) {
    const f = await fixture(
      createHubAddresses({
        allowPrivateHTTP: true,
        resolveHubURL: () => `http://${host}:7439`,
      }),
    )
    expect(await f.resolver.resolve({ hubURL: storedURL })).toBe('did:key:old')
    expect(f.fetch.mock.calls[0]?.[0]).toBe(`http://${host}:7439/info`)
    expect(await f.records.getServerDID(storedURL)).toBe('did:key:old')
    expect(await f.records.getServerDID(`http://${host}:7439/`)).toBeNull()
    expect(await f.resolver.dialURL({ hubURL: storedURL })).toBe(`http://${host}:7439/relay`)
    expect(f.fetch).toHaveBeenCalledTimes(1)
  }
})

test('mapped custom paths are dialled as given without info lookup', async () => {
  const f = await fixture(
    createHubAddresses({
      allowPrivateHTTP: true,
      resolveHubURL: () => 'http://hub.local/custom?key=value',
    }),
  )
  expect(await f.resolver.dialURL({ hubURL })).toBe('http://hub.local/custom?key=value')
  expect(f.fetch).not.toHaveBeenCalled()
})

test('relay on stored origin is refused when it differs from dialled origin', async () => {
  const f = await fixture(createHubAddresses({ resolveHubURL: () => 'https://dial.example/' }))
  f.fetch.mockImplementation(async () =>
    Response.json({
      did: 'did:key:hub',
      protocols: { relay: 'https://hub.example/relay' },
    }),
  )
  await expect(f.resolver.dialURL({ hubURL })).rejects.toThrow('differs')
})

test.each(['http://hub.local', 'http://[::ffff:192.168.1.1]'])(
  'private HTTP refuses replacement identity at %s before store checks',
  async (dialled) => {
    const f = await fixture(
      createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: () => dialled }),
    )
    await f.resolver.resolve({ hubURL })
    f.setDID('did:key:new')
    const setServerDID = vi.spyOn(f.records, 'setServerDID')
    const refreshed = f.resolver.refresh({
      hubURL,
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    })
    await expect(refreshed).rejects.toBeInstanceOf(HubIdentityUnverifiedError)
    await expect(refreshed).rejects.toMatchObject({
      hubURL,
      knownDID: 'did:key:old',
      answeredDID: 'did:key:new',
    })
    expect(await f.records.getServerDID(hubURL)).toBe('did:key:old')
    expect(setServerDID).not.toHaveBeenCalled()
    expect(f.readStoreID).not.toHaveBeenCalled()
    expect(f.onChanged).not.toHaveBeenCalled()
  },
)

test('private HTTP keeps an invited identity that was never stored', async () => {
  const privateURL = 'http://10.0.0.1/'
  const f = await fixture(createHubAddresses({ allowPrivateHTTP: true }))
  const refusedDID = await f.resolver.resolve({ hubURL: privateURL, hint: 'did:key:invited' })
  await expect(
    f.resolver.refresh({ hubURL: privateURL, refusedDID, expectedStoreID: null }),
  ).rejects.toMatchObject({
    name: 'HubIdentityUnverifiedError',
    knownDID: 'did:key:invited',
    answeredDID: 'did:key:old',
  })
  expect(await f.records.getServerDID(privateURL)).toBeNull()
  expect(f.readStoreID).not.toHaveBeenCalled()
})

test('private HTTP permits unchanged identities and hints without writing hints', async () => {
  const privateURL = 'http://10.0.0.1/'
  const f = await fixture(createHubAddresses({ allowPrivateHTTP: true }))
  expect(await f.resolver.resolve({ hubURL: privateURL, hint: 'invited' })).toBe('invited')
  expect(f.fetch).not.toHaveBeenCalled()
  expect(await f.records.getServerDID(privateURL)).toBeNull()
  await f.resolver.resolve({ hubURL: privateURL })
  expect(
    await f.resolver.refresh({
      hubURL: privateURL,
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    }),
  ).toBe('did:key:old')
  expect(f.readStoreID).not.toHaveBeenCalled()
  expect(f.onChanged).not.toHaveBeenCalled()
})

test('mapped loopback HTTP can refresh and readStoreID receives stored URL', async () => {
  const privateURL = 'http://192.168.1.2/'
  const f = await fixture(
    createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: () => 'http://127.0.0.1/' }),
  )
  await f.resolver.resolve({ hubURL: privateURL })
  f.setDID('did:key:new')
  expect(
    await f.resolver.refresh({
      hubURL: privateURL,
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    }),
  ).toBe('did:key:new')
  expect(f.readStoreID).toHaveBeenCalledWith({
    hubURL: privateURL,
    serverDID: 'did:key:new',
    signal: undefined,
  })
  expect(f.onChanged).toHaveBeenCalledWith({
    hubURL: privateURL,
    previousDID: 'did:key:old',
    serverDID: 'did:key:new',
  })
})

test('identity defaults refuse private HTTP and invalid mappings never reach fetch', async () => {
  const f = await fixture()
  await expect(f.resolver.resolve({ hubURL: 'http://10.0.0.1' })).rejects.toThrow('HTTPS')
  await expect(f.resolver.dialURL({ hubURL: 'http://10.0.0.1' })).rejects.toThrow('HTTPS')
  const mapped = await fixture(
    createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: () => 'http://public.example/' }),
  )
  await expect(mapped.resolver.resolve({ hubURL })).rejects.toThrow('HTTPS')
  await expect(mapped.resolver.dialURL({ hubURL })).rejects.toThrow('HTTPS')
  expect(mapped.fetch).not.toHaveBeenCalled()
})

test('lookups belong to the address that answered them', async () => {
  const stored = 'http://127.0.0.1:7439/'
  let dialled = 'http://10.0.0.8/'
  const s = await createMemoryDeviceWorld().open()
  const records = (await s.device(s.base)).hubs
  const answers = new Map([
    ['http://10.0.0.8/info', { did: 'did:key:first', protocols: { relay: '/first' } }],
    ['http://10.0.0.9/info', { did: 'did:key:second', protocols: { relay: '/second' } }],
  ])
  const fetch = vi.fn(async (input: RequestInfo | URL) => {
    const answer = answers.get(String(input))
    if (answer == null) throw new Error('Unreachable')
    return Response.json(answer)
  })
  const resolver = createHubIdentityResolver({
    addresses: createHubAddresses({ allowPrivateHTTP: true, resolveHubURL: () => dialled }),
    records: async () => records,
    runtime: createRuntime({ fetch }),
    readStoreID: async () => 'store',
  })
  expect(await resolver.dialURL({ hubURL: stored })).toBe('http://10.0.0.8/first')
  dialled = 'http://10.0.0.9/'
  expect(await resolver.dialURL({ hubURL: stored })).toBe('http://10.0.0.9/second')
  expect(await resolver.resolve({ hubURL: stored })).toBe('did:key:second')
  dialled = 'http://10.0.0.7/'
  expect(await resolver.dialURL({ hubURL: stored })).toBe('http://10.0.0.7/')
  dialled = 'http://10.0.0.9/'
  expect(await resolver.dialURL({ hubURL: stored })).toBe('http://10.0.0.9/second')
})

test('private HTTP does not store a hint that the hub refused', async () => {
  const privateURL = 'http://10.0.0.1/'
  const f = await fixture(createHubAddresses({ allowPrivateHTTP: true }))
  const refreshed = await f.resolver.refresh({
    hubURL: privateURL,
    refusedDID: 'did:key:old',
    expectedStoreID: null,
  })
  expect(refreshed).toBe('did:key:old')
  expect(await f.records.getServerDID(privateURL)).toBeNull()
  expect(f.readStoreID).not.toHaveBeenCalled()
})

test('a refused address owns the identity lookup and store check despite mapping changes', async () => {
  const resolveHubURL = vi.fn(() => 'https://other.example/')
  const f = await fixture(createHubAddresses({ resolveHubURL }))
  await f.records.setServerDID({ hubURL, expected: null, serverDID: 'did:key:old' })
  f.setDID('did:key:new')
  const address = 'https://refused.example/relay'
  expect(
    await f.resolver.refresh({
      hubURL,
      address,
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    }),
  ).toBe('did:key:new')
  expect(resolveHubURL).not.toHaveBeenCalled()
  expect(f.fetch.mock.calls[0]?.[0]).toBe('https://refused.example/info')
  expect(f.readStoreID).toHaveBeenCalledWith({
    hubURL,
    address,
    serverDID: 'did:key:new',
    signal: undefined,
  })
  expect(await f.resolver.dialURL({ hubURL, address })).toBe(address)
  expect(resolveHubURL).not.toHaveBeenCalled()
})

test('stopping the resolver owner aborts an in-flight information request', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const owner = new AbortController()
  const started = Promise.withResolvers<void>()
  const stopped = vi.fn()
  const resolver = createHubIdentityResolver({
    signal: owner.signal,
    records: async () => (await storage.device(storage.base)).hubs,
    runtime: createRuntime({
      fetch: async (_url, init) => {
        started.resolve()
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener(
            'abort',
            () => {
              stopped()
              reject(init.signal?.reason)
            },
            { once: true },
          )
        })
      },
    }),
    readStoreID: async () => 'store',
  })
  const pending = resolver.resolve({ hubURL, signal: owner.signal })
  await started.promise
  owner.abort(new Error('Stopped'))
  await expect(pending).rejects.toThrow('Stopped')
  expect(stopped).toHaveBeenCalledOnce()
})

test('an aborted store check cannot install a changed identity when it completes late', async () => {
  const f = await fixture()
  await f.resolver.resolve({ hubURL })
  f.setDID('did:key:new')
  const started = Promise.withResolvers<void>()
  const held = Promise.withResolvers<string>()
  f.readStoreID.mockImplementation(async () => {
    started.resolve()
    return held.promise
  })
  const owner = new AbortController()
  const pending = f.resolver.refresh({
    hubURL,
    address: hubURL,
    refusedDID: 'did:key:old',
    expectedStoreID: 'store',
    signal: owner.signal,
  })
  await started.promise
  owner.abort(new Error('Stopped'))
  held.resolve('store')
  await expect(pending).rejects.toThrow('Stopped')
  expect(await f.records.getServerDID(hubURL)).toBe('did:key:old')
  expect(f.onChanged).not.toHaveBeenCalled()
})

test('an explicit refused address must pass the address rules before lookup', async () => {
  const f = await fixture()
  await expect(
    f.resolver.refresh({
      hubURL,
      address: 'http://public.example/',
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    }),
  ).rejects.toThrow('HTTPS')
  expect(f.fetch).not.toHaveBeenCalled()
  expect(f.readStoreID).not.toHaveBeenCalled()
})

test.each([false, true])(
  'invalidation prevents late lookup results and failures from filling caches: %s',
  async (reject) => {
    const f = await fixture()
    const late = Promise.withResolvers<Response>()
    f.fetch.mockImplementationOnce(() => late.promise)
    const old = f.resolver.dialURL({ hubURL })
    await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
    f.resolver.invalidate()
    f.fetch.mockResolvedValue(
      Response.json({ did: 'did:key:fresh', protocols: { relay: '/fresh' } }),
    )
    expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/fresh')
    if (reject) late.reject(new Error('old network'))
    else late.resolve(Response.json({ did: 'did:key:old', protocols: { relay: '/old' } }))
    expect(await old).toBe('https://hub.example/fresh')
    expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/fresh')
    expect(f.fetch).toHaveBeenCalledTimes(2)
  },
)

test('invalid explicit and refused addresses never issue requests', async () => {
  const f = await fixture()
  await f.records.setServerDID({ hubURL, expected: null, serverDID: 'old' })
  const address = 'https://hub.invalid/relay'
  await expect(f.resolver.dialURL({ hubURL, address })).rejects.toThrow('No address')
  await expect(
    f.resolver.refresh({ hubURL, address, refusedDID: 'old', expectedStoreID: null }),
  ).rejects.toThrow('No address')
  expect(f.fetch).not.toHaveBeenCalled()
  expect(f.readStoreID).not.toHaveBeenCalled()
})

test('a stale lookup failure does not delay a new network lookup', async () => {
  const f = await fixture()
  const late = Promise.withResolvers<Response>()
  f.fetch.mockImplementationOnce(() => late.promise)
  const old = f.resolver.dialURL({ hubURL })
  await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  f.fetch.mockResolvedValue(Response.json({ did: 'did:key:fresh', protocols: { relay: '/fresh' } }))
  late.reject(new Error('old network'))
  expect(await old).toBe('https://hub.example/fresh')
  expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/fresh')
  expect(f.fetch).toHaveBeenCalledTimes(2)
})

test('invalidation restarts a lookup whose address resolver completes on the old network', async () => {
  const late = Promise.withResolvers<string>()
  const resolveHubURL = vi
    .fn()
    .mockImplementationOnce(() => late.promise)
    .mockResolvedValue('https://new.example/')
  const f = await fixture(createHubAddresses({ resolveHubURL }))
  const old = f.resolver.dialURL({ hubURL })
  await expect.poll(() => resolveHubURL.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  late.resolve('https://old.example/')
  await old
  expect(f.fetch.mock.calls.map(([url]) => String(url))).not.toContain('https://old.example/info')
})

test.each([false, true])(
  'invalidation clears completed lookup cache entries, failure %s',
  async (failure) => {
    const f = await fixture()
    if (failure) f.fetch.mockRejectedValueOnce(new Error('old network'))
    await f.resolver.dialURL({ hubURL })
    f.resolver.invalidate()
    f.fetch.mockResolvedValue(
      Response.json({ did: 'did:key:fresh', protocols: { relay: '/fresh' } }),
    )
    expect(await f.resolver.dialURL({ hubURL })).toBe('https://hub.example/fresh')
    expect(f.fetch).toHaveBeenCalledTimes(2)
  },
)

test('an identity answered by the previous network is not trusted', async () => {
  const f = await fixture()
  const late = Promise.withResolvers<Response>()
  f.fetch.mockImplementationOnce(() => late.promise)
  const resolving = f.resolver.resolve({ hubURL })
  await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  f.setDID('did:key:fresh')
  late.resolve(Response.json({ did: 'did:key:previous', protocols: {} }))
  expect(await resolving).toBe('did:key:fresh')
  expect(await f.records.getServerDID(hubURL)).toBe('did:key:fresh')
})

test('a lookup that spans a network change dials the new address', async () => {
  const late = Promise.withResolvers<Response>()
  const resolveHubURL = vi
    .fn()
    .mockResolvedValueOnce('https://old.example/')
    .mockResolvedValue('https://new.example/')
  const f = await fixture(createHubAddresses({ resolveHubURL }))
  f.fetch.mockImplementationOnce(() => late.promise)
  const dialling = f.resolver.dialURL({ hubURL })
  await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  late.resolve(Response.json({ did: 'did:key:old', protocols: { relay: '/old' } }))
  expect(await dialling).toBe('https://new.example/relay')
})

test('a network change ends a lookup that never answers and asks the new address once', async () => {
  const resolveHubURL = vi
    .fn()
    .mockResolvedValueOnce('https://old.example/')
    .mockResolvedValue('https://new.example/')
  const f = await fixture(createHubAddresses({ resolveHubURL }))
  f.fetch.mockImplementationOnce(() => new Promise(() => {}))
  const dialling = f.resolver.dialURL({ hubURL })
  await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  expect(await dialling).toBe('https://new.example/relay')
  expect(f.fetch.mock.calls.map(([url]) => String(url))).toEqual([
    'https://old.example/info',
    'https://new.example/info',
  ])
})

test('an explicit address keeps its relay path when a lookup spans a network change', async () => {
  const f = await fixture()
  f.fetch.mockImplementationOnce(() => new Promise(() => {}))
  const dialling = f.resolver.dialURL({ hubURL, address: 'https://work.example/' })
  await expect.poll(() => f.fetch.mock.calls.length).toBe(1)
  f.resolver.invalidate()
  expect(await dialling).toBe('https://work.example/relay')
})

test.each(['lookup', 'store', 'failed store'] as const)(
  'a refresh asks again when the network changes during its %s check',
  async (step) => {
    const f = await fixture()
    await f.records.setServerDID({ hubURL, expected: null, serverDID: 'did:key:old' })
    const held = Promise.withResolvers<string>()
    void held.promise.catch(() => {})
    f.setDID('did:key:previous')
    if (step === 'lookup') f.fetch.mockImplementationOnce(() => new Promise(() => {}))
    else f.readStoreID.mockImplementationOnce(() => held.promise)
    const refreshing = f.resolver.refresh({
      hubURL,
      refusedDID: 'did:key:old',
      expectedStoreID: 'store',
    })
    const waiting = step === 'lookup' ? f.fetch : f.readStoreID
    await expect.poll(() => waiting.mock.calls.length).toBe(1)
    f.resolver.invalidate()
    f.setDID('did:key:fresh')
    if (step === 'failed store') held.reject(new Error('Network gone'))
    else held.resolve('store')
    expect(await refreshing).toBe('did:key:fresh')
    expect(await f.records.getServerDID(hubURL)).toBe('did:key:fresh')
    expect(f.onChanged).toHaveBeenCalledOnce()
  },
)

test('a refresh for a known connection writes no other identity', async () => {
  const f = await fixture()
  await f.records.setServerDID({ hubURL, expected: null, serverDID: 'did:key:old' })
  f.setDID('did:key:other')
  await expect(
    f.resolver.refresh({
      hubURL,
      refusedDID: 'did:key:old',
      expectedDID: 'did:key:connected',
      expectedStoreID: 'store',
    }),
  ).rejects.toThrow('differs')
  expect(await f.records.getServerDID(hubURL)).toBe('did:key:old')
  expect(f.onChanged).not.toHaveBeenCalled()
})
