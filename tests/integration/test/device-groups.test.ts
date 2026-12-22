import {
  ControllerSignerMissingError,
  createDevice,
  createHubRegistry,
  HubChainsUnsupportedError,
} from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { deriveChainID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { readHubAnchorKeys, signLedgerEntry } from '@kumiai/mls'
import type { ControllerSigner } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const protocols = { app: { ping: { type: 'event' as const, retain: 'log' as const } } }
const handlers = () => ({ app: { ping: async () => {} } })
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const controllerSigner: ControllerSigner = {
  controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
  signController: async () => null,
}
const hubURL = 'https://hub.example/'

async function setup(options: { chains?: boolean; signReply?: boolean; authorize?: boolean } = {}) {
  const wire = wireFixture(cleanup, {
    ...options,
    authorize: options.authorize ? () => true : undefined,
  })
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const runtime = createRuntime({
    fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
  })
  const params = {
    identity,
    storage,
    runtime,
    protocols,
    handlers,
    controllerSigner,
    createHubTransport: () => wire.openTransport(),
  }
  return { wire, params, storage }
}

for (const anchored of [false, true]) {
  test(`creates and restarts a real ${anchored ? 'anchored' : 'unanchored'} hub peer`, async () => {
    const { wire, params, storage } = await setup({ chains: anchored, authorize: !anchored })
    const device = await createDevice(params)
    const group = await device.createGroup({ hub: hubURL, anchored })
    expect(group.anchored).toBe(anchored)
    await group.protocol('app').dispatch('ping')
    await vi.waitFor(() => expect(device.failedGroups()).toEqual([]))
    const record = await (await storage.device(storage.base)).groups.get(group.id)
    expect(record?.source?.logSource).toBe(`hub:${await wire.store.storeID()}`)
    if (anchored) {
      const anchor = (await group.snapshot()).anchor
      if (anchor == null) throw new Error('Missing group anchor')
      const keys = readHubAnchorKeys(anchor)
      if (keys == null) throw new Error('Missing hub anchor')
      await vi.waitFor(async () => {
        expect(
          await wire.store.getChain({ chainID: toB64U(deriveChainID(keys.genesisKey)) }),
        ).not.toBeNull()
      })
    }
    await device.dispose()
    const reopened = await createDevice(params)
    cleanup.push(() => reopened.dispose())
    const restored = reopened.group(group.id)
    if (restored == null) throw new Error('Missing restored group')
    await restored.protocol('app').dispatch('ping')
    expect(restored.hubURL).toBe(hubURL)
  })
}

test('anchored preflight failures leave no group, identity or hook effect', async () => {
  for (const mode of ['signer', 'chains', 'unsigned', 'wrongDID'] as const) {
    const { params, storage } = await setup({
      chains: mode !== 'chains',
      signReply: mode !== 'unsigned',
    })
    const joined = vi.fn(async () => {})
    if (mode === 'wrongDID') {
      await (await storage.device(storage.base)).hubs.setServerDID({
        hubURL,
        expected: null,
        serverDID: (await deviceIdentity()).longForm,
      })
    }
    const before = await (await storage.device(storage.base)).hubs.getServerDID(hubURL)
    const device = await createDevice({
      ...params,
      controllerSigner: mode === 'signer' ? undefined : controllerSigner,
      hooks: { joined },
    })
    const creating = device.createGroup({ hub: hubURL })
    if (mode === 'signer')
      await expect(creating).rejects.toBeInstanceOf(ControllerSignerMissingError)
    else if (mode === 'chains')
      await expect(creating).rejects.toBeInstanceOf(HubChainsUnsupportedError)
    else {
      const rejected = expect(creating).rejects.toThrow()
      await new Promise((resolve) => setTimeout(resolve, 100))
      await device.dispose()
      await rejected
    }
    expect(await (await storage.device(storage.base)).groups.list()).toEqual([])
    expect(await (await storage.device(storage.base)).hubs.getServerDID(hubURL)).toBe(before)
    expect(joined).not.toHaveBeenCalled()
    await device.dispose()
  }
})

test('devices sharing an identity and registry share a transport, other identities do not', async () => {
  const { params } = await setup({ authorize: true })
  let connections = 0
  const hubs = createHubRegistry()
  const createHubTransport = () => {
    connections++
    return params.createHubTransport()
  }
  const a = await createDevice({ ...params, hubs, createHubTransport })
  const b = await createDevice({
    ...params,
    hubs,
    createHubTransport,
    storage: await createMemoryDeviceWorld().open(),
  })
  const c = await createDevice({
    ...params,
    hubs,
    createHubTransport,
    identity: await deviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
  })
  cleanup.push(
    () => a.dispose(),
    () => b.dispose(),
    () => c.dispose(),
  )
  for (const device of [a, b, c]) {
    const group = await device.createGroup({ hub: hubURL, anchored: false })
    await group.protocol('app').dispatch('ping')
  }
  expect(connections).toBe(2)
})

test('restores snapshots while the hub is down, then starts after retry', async () => {
  const { params } = await setup({ authorize: true })
  const device = await createDevice(params)
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await group.protocol('app').dispatch('ping')
  await device.dispose()
  let offline = true
  const reopened = await createDevice({
    ...params,
    createHubTransport: () => {
      if (offline) throw new Error('offline')
      return params.createHubTransport()
    },
  })
  cleanup.push(() => reopened.dispose())
  expect((await reopened.group(group.id)?.snapshot())?.groupID).toBe(group.id)
  const sending = reopened.group(group.id)?.protocol('app').dispatch('ping')
  offline = false
  await reopened.retryHubs()
  await sending
})

for (const anchored of [false, true]) {
  test(`creation and first contact preserve atomic state after every write, anchored ${anchored}`, async () => {
    const { params } = await setup({ authorize: true })
    let boundaries = 0
    for (let boundary = 0; boundary <= boundaries; boundary++) {
      const world = createMemoryDeviceWorld()
      const crash = createCrashingStorage(await world.open())
      const storage = crash.storage
      const device = await createDevice({
        ...params,
        storage,
        hooks: {
          joined: async (tx) => {
            await (await storage.device(tx)).hubs.setServerDID({
              hubURL: 'https://effect.example/',
              expected: null,
              serverDID: 'joined',
            })
          },
        },
      })
      const failed = Promise.withResolvers<void>()
      device.events.on('groupFailed', () => failed.resolve())
      const initial = crash.writes()
      if (boundary > 0) crash.crashAfter(boundary)
      const group = await device
        .createGroup({ hub: hubURL, anchored, groupID: 'crash' })
        .catch(() => undefined)
      if (group != null)
        await Promise.race([
          group
            .protocol('app')
            .dispatch('ping')
            .catch(() => {}),
          failed.promise,
        ])
      if (boundary === 0) boundaries = crash.writes() - initial
      const reopened = await world.open()
      const store = await reopened.device(reopened.base)
      const record = await store.groups.get('crash')
      const state = await (await reopened.store(reopened.base)).get('crash')
      expect(record != null).toBe(state != null && !state.deleted)
      expect(record != null).toBe(
        (await store.hubs.getServerDID('https://effect.example/')) === 'joined',
      )
      if (record?.source != null) expect(record.source.logSource).toMatch(/^hub:/)
      await device.dispose().catch(() => {})
    }
    expect(boundaries).toBeGreaterThan(0)
  }, 30_000)
}

test('a hub that opens as a dispatch begins does not lose its waiter', async () => {
  const { params } = await setup({ authorize: true })
  const connecting = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const device = await createDevice({
    ...params,
    createHubTransport: async () => {
      connecting.resolve()
      await release.promise
      return params.createHubTransport()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await connecting.promise
  const sending = group.protocol('app').dispatch('ping')
  queueMicrotask(() => release.resolve())
  await sending
  expect(device.failedGroups()).toEqual([])
})

test('refuses initial anchored ledger entries without retaining a mismatched registration', async () => {
  const { params, storage } = await setup()
  const joined = vi.fn(async () => {})
  const device = await createDevice({ ...params, hooks: { joined } })
  cleanup.push(() => device.dispose())
  await expect(
    device.createGroup({
      hub: hubURL,
      groupID: 'initial-ledger',
      ledgerEntries: async (snapshot) => [
        await signLedgerEntry({
          identity: params.identity,
          entry: {
            type: 'app.initial',
            groupID: snapshot.groupID,
            subject: params.identity.id,
            value: 'initial',
          },
        }),
      ],
    }),
  ).rejects.toThrow('preparation before hub registration')
  expect(await (await storage.device(storage.base)).groups.get('initial-ledger')).toBeNull()
  expect(await (await storage.group(storage.base, 'initial-ledger')).registration.get()).toBeNull()
  expect(joined).not.toHaveBeenCalled()
})
