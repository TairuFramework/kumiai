import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { HubStoreChangedError } from '@kumiai/hub-client'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubIdentityResolver } from '../src/hub-identity.js'

const hubURL = 'https://hub.example/'
async function fixture() {
  const s = await createMemoryDeviceWorld().open()
  const records = (await s.device(s.base)).hubs
  let did = 'did:key:old'
  const fetch = vi.fn(async () => Response.json({ did, protocols: { relay: '/relay' } }))
  const readStoreID = vi.fn(
    async (_params: { hubURL: string; serverDID: string; signal?: AbortSignal }) => 'store',
  )
  const onChanged = vi.fn()
  const resolver = createHubIdentityResolver({
    records: async () => records,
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
  await expect(f.resolver.resolve({ hubURL: 'https://other.example' })).rejects.toThrow('offline')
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
