import { createDevice, createHubAddresses, createHubRegistry, hubAliasURL } from '@kumiai/device'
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

for (const mode of ['fallback', 'wrong', 'removed', 'shared'] as const) {
  test(`device address selection with ${mode} preserves hub identity and group traffic`, async () => {
    const good = wireFixture(cleanup, { authorize: () => true })
    const wrongActions: Array<string> = []
    const wrong = wireFixture(cleanup, {
      authorize: (request) => {
        wrongActions.push(request.action)
        return true
      },
    })
    const storage = await createMemoryDeviceWorld().open()
    const records = (await storage.device(storage.base)).hubs
    const hubURL = 'https://hub.example/'
    const home = 'https://home.example/relay'
    const work = 'https://work.example/relay'
    await records.setServerDID({ hubURL, expected: null, serverDID: good.identity.id })
    await records.setAddress({ hubURL, address: home })
    const addresses = createHubAddresses({
      resolveHubURL: () => (mode === 'removed' ? [work] : [work, home]),
    })
    const dialled: Array<string> = []
    const device = await createDevice({
      identity: await deviceIdentity(),
      storage,
      addresses,
      hubs: createHubRegistry({ addresses }),
      runtime: createRuntime({
        fetch: async (url) =>
          Response.json({
            did:
              String(url).includes('home') && mode === 'wrong'
                ? wrong.identity.id
                : good.identity.id,
            protocols: {},
          }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: async ({ dialURL }: { dialURL: string; signal: AbortSignal }) => {
        dialled.push(dialURL)
        if (dialURL === home) {
          if (mode === 'wrong') return wrong.openTransport()
          throw new Error('Home unreachable')
        }
        return good.openTransport()
      },
    })
    cleanup.push(() => device.dispose())
    const group = await device.createGroup({ hub: hubURL, anchored: false })
    await expect.poll(() => group.health().running).toBe(true)
    expect(dialled).toEqual(mode === 'removed' ? [work] : [home, work])
    if (mode === 'shared') {
      await device.createGroup({ hub: hubURL, anchored: false })
      expect(dialled).toEqual([home, work])
    }
    await expect.poll(() => records.getAddress(hubURL)).toBe(work)
    expect(await records.getServerDID(hubURL)).toBe(good.identity.id)
    expect(wrongActions).toEqual([])
  })
}

test.each([false, true])(
  'a declined foreign address does not block the original hub after an outage with identity rotation: %s',
  async (rotate) => {
    const good = wireFixture(cleanup, { authorize: () => true })
    const wrong = wireFixture(cleanup, { authorize: () => true })
    const storage = await createMemoryDeviceWorld().open()
    const records = (await storage.device(storage.base)).hubs
    const hubURL = 'https://hub.example/'
    await records.setServerDID({ hubURL, expected: null, serverDID: good.identity.id })
    let online = true
    let initial = true
    let attempts = 0
    let lookups = 0
    const params = {
      identity: await deviceIdentity(),
      storage,
      addresses: createHubAddresses({
        resolveHubURL: () =>
          initial
            ? ['https://right.example/relay']
            : ['https://wrong.example/relay', 'https://right.example/relay'],
      }),
      hubs: createHubRegistry({
        create: (params) =>
          createHubLike({ ...params, backoffBaseMs: 20, backoffMaxMs: 20, backoffJitter: 0 }),
      }),
      runtime: createRuntime({
        fetch: async (url) => {
          if (String(url).includes('wrong')) lookups++
          return Response.json({
            did: String(url).includes('wrong') ? wrong.identity.id : good.identity.id,
            protocols: {},
          })
        },
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: async ({ dialURL }: { dialURL: string; signal: AbortSignal }) => {
        if (dialURL.includes('wrong')) return wrong.openTransport()
        attempts++
        if (!online) throw new Error('Offline')
        return good.openTransport()
      },
    }
    const first = await createDevice(params)
    const created = await first.createGroup({ hub: hubURL, anchored: false })
    await expect.poll(() => created.health().running).toBe(true)
    await first.dispose()
    await records.setAddress({ hubURL, address: 'https://wrong.example/relay' })
    initial = false
    online = false
    attempts = 0
    const device = await createDevice(params)
    cleanup.push(() => device.dispose())
    const group = device.group(created.id)
    if (group == null) throw new Error('Missing group')
    await expect.poll(() => attempts, { timeout: 20_000 }).toBeGreaterThanOrEqual(3)
    const priorLookups = lookups
    expect(await records.getServerDID(hubURL)).toBe(good.identity.id)
    if (rotate) await good.rotateIdentity()
    online = true
    await expect.poll(() => group.health().hub, { timeout: 20_000 }).toBe('connected')
    expect(lookups).toBe(priorLookups)
    await expect.poll(() => records.getServerDID(hubURL)).toBe(good.identity.id)
  },
  40_000,
)

test('identity rotation keeps the refused address through lookup, store check and replacement', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const storage = await createMemoryDeviceWorld().open()
  const hubURL = 'https://hub.example/'
  const home = 'https://home.example/relay'
  let mapping = [home]
  let changeMapping = false
  const dialled: Array<string> = []
  const params = {
    identity: await deviceIdentity(),
    storage,
    addresses: createHubAddresses({ resolveHubURL: () => mapping }),
    runtime: createRuntime({
      fetch: async (url) => {
        if (changeMapping) mapping = ['https://other.example/relay']
        expect(String(url)).toBe('https://home.example/info')
        return Response.json({ did: wire.identity.id, protocols: {} })
      },
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: async ({ dialURL }: { dialURL: string; signal: AbortSignal }) => {
      dialled.push(dialURL)
      if (dialURL !== home) throw new Error('Wrong address')
      return wire.openTransport()
    },
  }
  const first = await createDevice(params)
  const original = await first.createGroup({ hub: hubURL, anchored: false })
  await expect.poll(() => original.health().running).toBe(true)
  await first.dispose()
  const oldDID = wire.identity.id
  await wire.rotateIdentity()
  changeMapping = true
  dialled.length = 0
  const notices: Array<string> = []
  const reopened = await createDevice(params)
  cleanup.push(() => reopened.dispose())
  reopened.events.on('securityNotice', (notice) => notices.push(notice.serverDID))
  await expect.poll(() => notices).toEqual([wire.identity.id])
  await expect.poll(() => reopened.group(original.id)?.health().hub).toBe('connected')
  expect(dialled).toEqual([home, home, home])
  expect(notices).toEqual([wire.identity.id])
  expect(oldDID).not.toBe(wire.identity.id)
  expect(await (await storage.device(storage.base)).hubs.getServerDID(hubURL)).toBe(
    wire.identity.id,
  )
})

test('disposal closes a candidate transport that arrives after the device stops', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const storage = await createMemoryDeviceWorld().open()
  const hubURL = 'https://hub.example/'
  await (await storage.device(storage.base)).hubs.setServerDID({
    hubURL,
    expected: null,
    serverDID: wire.identity.id,
  })
  const late = wire.openTransport()
  const close = vi.spyOn(late, 'dispose')
  const gate = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const device = await createDevice({
    identity: await deviceIdentity(),
    storage,
    addresses: createHubAddresses({ resolveHubURL: () => ['https://home.example/relay'] }),
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: async () => {
      started.resolve()
      await gate.promise
      return late
    },
  })
  const creating = device.createGroup({ hub: hubURL, anchored: false })
  void creating.catch(() => {})
  await started.promise
  await device.dispose()
  gate.resolve()
  const group = await creating
  expect(group.health().running).toBe(false)
  await expect.poll(() => close.mock.calls.length).toBeGreaterThan(0)
})

test('another address is used when the refused one disappears after its new identity was accepted', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const storage = await createMemoryDeviceWorld().open()
  const hubURL = 'https://hub.example/'
  const home = 'https://home.example/relay'
  const work = 'https://work.example/relay'
  let accepted: boolean | undefined
  const dialled: Array<string> = []
  const params = {
    identity: await deviceIdentity(),
    storage,
    addresses: createHubAddresses({ resolveHubURL: () => [home, work] }),
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: async ({ dialURL }: { dialURL: string; signal: AbortSignal }) => {
      dialled.push(dialURL)
      if (accepted === true && dialURL === home) throw new Error('Home unreachable')
      if (accepted === false && dialURL === work) throw new Error('Work unreachable')
      return wire.openTransport()
    },
  }
  const first = await createDevice(params)
  const original = await first.createGroup({ hub: hubURL, anchored: false })
  await expect.poll(() => original.health().running).toBe(true)
  await first.dispose()
  await wire.rotateIdentity()
  accepted = false
  dialled.length = 0
  const reopened = await createDevice(params)
  cleanup.push(() => reopened.dispose())
  reopened.events.on('securityNotice', () => {
    accepted = true
  })
  await expect
    .poll(() => reopened.group(original.id)?.health().hub, { timeout: 10_000 })
    .toBe('connected')
  expect(dialled.at(-1)).toBe(work)
}, 20_000)

test('aliases survive create, invite, join and restart across different device addresses', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const alias = hubAliasURL(wire.identity.id)
  const storages = await Promise.all([
    createMemoryDeviceWorld().open(),
    createMemoryDeviceWorld().open(),
  ])
  const identities = await Promise.all([deviceIdentity(), deviceIdentity()])
  const dialled: Array<string> = []
  const open = async (index: number) => {
    const storage = storages[index]
    const identity = identities[index]
    if (storage == null || identity == null) throw new Error('Missing device')
    const address = index === 0 ? 'https://home.example/relay' : 'https://work.example/relay'
    const device = await createDevice({
      identity,
      storage,
      protocols: {},
      handlers: () => ({}),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      addresses: createHubAddresses({ resolveHubURL: (url) => (url === alias ? address : url) }),
      createHubTransport: async ({ dialURL }) => {
        dialled.push(dialURL)
        expect(dialURL).toBe(address)
        return wire.openTransport()
      },
    })
    cleanup.push(() => device.dispose())
    return device
  }
  const first = await open(0)
  const second = await open(1)
  const group = await first.createGroup({ hub: alias, anchored: false })
  const prepared = await second.prepareJoin()
  const invite = await group.invite(prepared.request)
  const joined = await second.join(invite)
  expect(joined.hubURL).toBe(alias)
  expect((await joined.snapshot()).members).toHaveLength(2)
  await first.dispose()
  const reopened = await open(0)
  await expect.poll(() => reopened.group(group.id)?.health().running).toBe(true)
  expect(reopened.group(group.id)?.hubURL).toBe(alias)
  expect(dialled).toContain('https://home.example/relay')
  expect(dialled).toContain('https://work.example/relay')
})

test('an unmapped alias fails without fetching or opening a transport', async () => {
  const fetch = vi.fn(async () => {
    throw new Error('Unexpected request')
  })
  const createHubTransport = vi.fn(async () => {
    throw new Error('Unexpected transport')
  })
  const device = await createDevice({
    identity: await deviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    runtime: createRuntime({ fetch }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport,
  })
  cleanup.push(() => device.dispose())
  const alias = hubAliasURL('did:example:hub')
  const group = await device.createGroup({ hub: alias, anchored: false })
  await expect(createHubAddresses().dial(alias)).rejects.toThrow('No address')
  await device.networkChanged()
  expect(group.health().running).toBe(false)
  expect(fetch).not.toHaveBeenCalled()
  expect(createHubTransport).not.toHaveBeenCalled()
})

test('network changes retain healthy connections and replace silent open connections', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  let silent = false
  let connections = 0
  const registry = createHubRegistry({
    create: (params) => {
      const hub = createHubLike(params)
      const info = hub.info
      hub.info = async () => {
        if (silent) return new Promise(() => {})
        if (info == null) throw new Error('Missing info')
        return info.call(hub)
      }
      return hub
    },
  })
  const device = await createDevice({
    identity: await deviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    hubs: registry,
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: async () => {
      connections++
      return wire.openTransport()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: 'https://hub.example/relay', anchored: false })
  await expect.poll(() => group.health().running).toBe(true)
  const count = connections
  await device.networkChanged()
  expect(connections).toBe(count)
  silent = true
  await Promise.all([device.networkChanged(), device.retryHubs()])
  await expect.poll(() => connections).toBe(count + 1)
  await expect.poll(() => group.health().hub).toBe('connected')
}, 15_000)

test('a device that joins a shared connection with an old identity asks every address', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const hubURL = 'https://hub.example/'
  const home = 'https://home.example/relay'
  const work = 'https://work.example/relay'
  const addresses = createHubAddresses({ resolveHubURL: () => [home, work] })
  const hubs = createHubRegistry({ addresses })
  const identity = await deviceIdentity()
  const open = async (serverDID: string) => {
    const storage = await createMemoryDeviceWorld().open()
    const records = (await storage.device(storage.base)).hubs
    await records.setServerDID({ hubURL, expected: null, serverDID })
    const device = await createDevice({
      identity,
      storage,
      addresses,
      hubs,
      runtime: createRuntime({
        fetch: async (url) => {
          if (String(url).includes('home')) throw new Error('Home unreachable')
          return Response.json({ did: wire.identity.id, protocols: {} })
        },
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: async ({ dialURL }: { dialURL: string; signal: AbortSignal }) => {
        if (dialURL === home) throw new Error('Home unreachable')
        return wire.openTransport()
      },
    })
    cleanup.push(() => device.dispose())
    return { device, records }
  }
  const first = await open(wire.identity.id)
  const group = await first.device.createGroup({ hub: hubURL, anchored: false })
  await expect.poll(() => group.health().running).toBe(true)
  const second = await open((await deviceIdentity()).id)
  const late = await second.device.createGroup({ hub: hubURL, anchored: false })
  await expect.poll(() => late.health().running, { timeout: 5000 }).toBe(true)
  await expect.poll(() => second.records.getServerDID(hubURL)).toBe(wire.identity.id)
})
