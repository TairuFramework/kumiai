import { normalizeDID } from '@kokuin/token'
import {
  ControllerSignerMissingError,
  createDevice,
  createHubRegistry,
  GroupRecordConflictError,
  HubChainsUnsupportedError,
} from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { deriveChainID, hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { AuthorizeHook } from '@kumiai/hub-server'
import {
  encodeGroupAnchor,
  readHubAnchorKeys,
  restoreGroupState,
  signLedgerEntry,
} from '@kumiai/mls'
import { createLedgerEntrySlot, GroupHandleRegistry } from '@kumiai/mls-rpc'
import { createRealGroupFactory, type MemoryScope, type RealMember } from '@kumiai/mls-rpc-testing'
import type { ControllerSigner } from '@kumiai/rpc'
import * as rpc from '@kumiai/rpc'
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
const waitFor: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    ...(typeof options === 'number' ? { interval: options } : options),
    timeout: 20_000,
  })

async function setup(
  options: { chains?: boolean; signReply?: boolean; authorize?: boolean | AuthorizeHook } = {},
) {
  const wire = wireFixture(cleanup, {
    ...options,
    authorize:
      typeof options.authorize === 'function'
        ? options.authorize
        : options.authorize
          ? () => true
          : undefined,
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
    await waitFor(() => expect(device.failedGroups()).toEqual([]))
    const record = await (await storage.device(storage.base)).groups.get(group.id)
    expect(record?.source?.logSource).toBe(`hub:${await wire.store.storeID()}`)
    if (anchored) {
      const anchor = (await group.snapshot()).anchor
      if (anchor == null) throw new Error('Missing group anchor')
      const keys = readHubAnchorKeys(anchor)
      if (keys == null) throw new Error('Missing hub anchor')
      await waitFor(async () => {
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
    const { wire, params } = await setup({ authorize: true })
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
        .createGroup({
          hub: hubURL,
          anchored,
          groupID: 'crash',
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
        })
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
      const savedDID = await store.hubs.getServerDID(hubURL)
      expect(savedDID != null).toBe(record?.source != null)
      if (record?.source != null) {
        expect(record.source.logSource).toMatch(/^hub:/)
        expect(normalizeDID(savedDID ?? '')).toBe(normalizeDID(wire.identity.id))
      }
      if (anchored) {
        const registration = await (await reopened.group(reopened.base, 'crash')).registration.get()
        expect(registration != null).toBe(record != null)
      }
      if (state != null && !state.deleted) {
        const restored = await restoreGroupState({ serialized: state.serialized })
        expect(restored.ledger.some((entry) => entry.verified.entry.type === 'app.initial')).toBe(
          true,
        )
      }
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

test('initial anchored ledger entries survive real hub startup and restart', async () => {
  const { params } = await setup()
  const joined = vi.fn(async () => {})
  const device = await createDevice({ ...params, hooks: { joined } })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({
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
  })
  await group.protocol('app').dispatch('ping')
  expect((await group.snapshot()).ledger).toHaveLength(1)
  expect(joined).toHaveBeenCalledOnce()
  await device.dispose()
  const restarted = await createDevice(params)
  cleanup.push(() => restarted.dispose())
  const restored = restarted.group(group.id)
  expect((await restored?.snapshot())?.ledger).toHaveLength(1)
  await restored?.protocol('app').dispatch('ping')
})

for (const anchored of [false, true]) {
  test(`saved source dispatches while offline and flushes automatically, anchored ${anchored}`, async () => {
    const { wire, params } = await setup({ authorize: !anchored })
    const original = await createDevice(params)
    const group = await original.createGroup({ hub: hubURL, anchored })
    await group.protocol('app').dispatch('ping')
    await original.dispose()
    const before = wire.publicationAttempts.length
    let offline = true
    const restarted = await createDevice({
      ...params,
      runtime: createRuntime({
        fetch: async () => {
          if (offline) throw new Error('offline discovery')
          return Response.json({ did: wire.identity.id, protocols: {} })
        },
      }),
      createHubTransport: () => {
        if (offline) throw new Error('offline transport')
        return params.createHubTransport()
      },
    })
    cleanup.push(() => restarted.dispose())
    const restored = restarted.group(group.id)
    if (restored == null) throw new Error('Missing group')
    await restored.protocol('app').dispatch('ping')
    expect(offline).toBe(true)
    expect(restarted.failedGroups()).toEqual([])
    offline = false
    await waitFor(() => expect(wire.publicationAttempts.length).toBeGreaterThan(before), {
      timeout: 10000,
    })
    const published = wire.publicationAttempts.at(-1)
    if (published == null) throw new Error('Missing publication')
    const binding = await wire.store.getTopicBinding({ topicID: published.topicID })
    const did = params.identity.id
    const proof =
      binding == null ? null : await wire.store.getProof({ chainID: binding.chainID, did })
    const version =
      binding == null ? null : await wire.store.getChainVersion({ chainID: binding.chainID })
    await waitFor(async () => {
      const page = await wire.store.fetchTopic({
        subscriberDID: did,
        topicID: published.topicID,
        ...(binding == null || proof == null || version == null
          ? {}
          : {
              read: {
                chainID: binding.chainID,
                expect: { version, proof: { did, revision: proof.revision } },
              },
            }),
      })
      expect(page.messages.some((message) => message.payload === published.payload)).toBe(true)
    })
  }, 30_000)
}

test('first contact retries three failed attempts without application intervention', async () => {
  const { params } = await setup({ authorize: true })
  let attempts = 0
  const device = await createDevice({
    ...params,
    createHubTransport: () => {
      if (++attempts <= 3) throw new Error('hub starting')
      return params.createHubTransport()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await waitFor(() => expect(attempts).toBeGreaterThan(3), { timeout: 10000 })
  await group.protocol('app').dispatch('ping')
  expect(device.failedGroups()).toEqual([])
}, 30_000)

test('terminal access refusal releases the lease and retry preserves group and protocol surfaces', async () => {
  let allow = true
  const { params } = await setup({ authorize: () => allow })
  const createPeer = rpc.createGroupPeer
  const peers: Array<{ dispose: () => Promise<void> }> = []
  const signals: Array<AbortSignal> = []
  const peerSpy = vi.spyOn(rpc, 'createGroupPeer').mockImplementation((input) => {
    const peer = createPeer(input)
    const dispose = vi.fn(() => peer.dispose())
    peers.push({ dispose })
    return { ...peer, dispose }
  })
  cleanup.push(async () => {
    peerSpy.mockRestore()
  })
  const hubs = createHubRegistry()
  const leases: Array<{ dispose: () => Promise<void> }> = []
  const transports: Array<{ dispose: () => Promise<void> }> = []
  const device = await createDevice({
    ...params,
    createHubTransport: () => {
      const transport = params.createHubTransport()
      transports.push(transport)
      return transport
    },
    hubs: {
      acquire: (input) => {
        const lease = hubs.acquire(input)
        const dispose = vi.fn(() => lease.dispose())
        leases.push({ dispose })
        return {
          ...lease,
          get connectionGate() {
            return lease.connectionGate
          },
          get connected() {
            return lease.connected
          },
          get chain() {
            return lease.chain
          },
          dispose,
        }
      },
    },
    handlers: ({ signal }) => {
      signals.push(signal)
      return handlers()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  const surface = group.protocol('app')
  await surface.dispatch('ping')
  allow = false
  await transports[0]?.dispose()
  await waitFor(() => expect(device.failedGroups()).toHaveLength(1))
  const cause = device.failedGroups()[0]?.error
  expect(cause).toMatchObject({ message: 'Not authorized to receive' })
  await expect(surface.dispatch('ping')).rejects.toBe(cause)
  await waitFor(() => {
    expect(leases[0]?.dispose).toHaveBeenCalledOnce()
    expect(peers[0]?.dispose).toHaveBeenCalledOnce()
    expect(signals[0]?.aborted).toBe(true)
  })
  allow = true
  await device.retryHubs()
  await surface.dispatch('ping')
  await waitFor(() => expect(device.failedGroups()).toEqual([]))
  expect(device.group(group.id)).toBe(group)
}, 30_000)

test('retryHubs does not wait for a hub that is still down', async () => {
  let allow = false
  let down = false
  const { params } = await setup({ authorize: () => allow })
  const device = await createDevice({
    ...params,
    createHubTransport: () => {
      if (down) throw new Error('Hub is down')
      return params.createHubTransport()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await waitFor(() => expect(device.failedGroups()).toHaveLength(1))
  down = true
  const retried = await Promise.race([
    Promise.all([device.retryHubs(), device.retryHubs()]).then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), 10_000)),
  ])
  expect(retried).toBe(true)
  expect(device.failedGroups()).toEqual([])
  allow = true
  down = false
  await group.protocol('app').dispatch('ping')
  expect(device.failedGroups()).toEqual([])
}, 60_000)

test('retry still refuses a replacement hub store', async () => {
  const { wire, params } = await setup({ authorize: true })
  const original = await createDevice(params)
  const group = await original.createGroup({ hub: hubURL, anchored: false })
  await group.protocol('app').dispatch('ping')
  await original.dispose()
  await wire.replaceServer()
  const reopened = await createDevice(params)
  cleanup.push(() => reopened.dispose())
  const failed = vi.fn()
  reopened.events.on('groupFailed', failed)
  await waitFor(() => expect(reopened.failedGroups()).toHaveLength(1), { timeout: 5000 })
  const before = failed.mock.calls.length
  await reopened.retryHubs()
  await waitFor(() => expect(failed.mock.calls.length).toBeGreaterThan(before), {
    timeout: 5000,
  })
  expect(reopened.failedGroups()[0]?.error).toBeDefined()
}, 30_000)

test('first contact saves its source before constructing handlers', async () => {
  const { params, storage } = await setup({ authorize: true })
  const checked = Promise.withResolvers<boolean>()
  const device = await createDevice({
    ...params,
    handlers: ({ group }) => {
      void storage.device(storage.base).then(async (ports) => {
        checked.resolve((await ports.groups.get(group.id))?.source != null)
      })
      return handlers()
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await group.protocol('app').dispatch('ping')
  expect(await checked.promise).toBe(true)
})

test('two members on a hub receive messages without asking for them', async () => {
  const { params } = await setup({ authorize: true })
  const real = await createRealGroupFactory(createLedgerEntrySlot)(1, 'device-delivery')
  const other = real.members[0]
  if (other == null) throw new Error('Missing member')
  const open = async (member: RealMember) => {
    const storage = await createMemoryDeviceWorld().open()
    const groupID = member.handle.groupID
    await (await storage.device(storage.base)).groups.insert({
      groupID,
      revision: 0,
      status: 'active',
      membership: 0,
      anchored: false,
      anchor: encodeGroupAnchor(member.handle.anchor),
      hubStoreID: null,
      designatedHubURL: hubURL,
      source: null,
      hubChange: null,
      installedPublishID: null,
      receipts: [],
    })
    const registry = new GroupHandleRegistry({ scopes: storage, runtime: createRuntime() })
    await registry.seed({ groupID, handle: member.handle, scope: storage.base })
    await registry.dispose()
    const ping = vi.fn(async () => {})
    const device = await createDevice({
      ...params,
      identity: member.identity,
      storage,
      handlers: () => ({ app: { ping } }),
    })
    cleanup.push(() => device.dispose())
    const group = device.group(groupID)
    if (group == null) throw new Error('Missing group')
    return { group, ping, storage }
  }
  const alice = await open(real.committer)
  const bob = await open(other)
  await bob.group.protocol('app').dispatch('ping')
  await waitFor(() => expect(alice.ping).toHaveBeenCalledTimes(1), { timeout: 20_000 })
  await Promise.all(Array.from({ length: 100 }, () => alice.group.protocol('app').dispatch('ping')))
  await waitFor(() => expect(bob.ping).toHaveBeenCalledTimes(100), { timeout: 20_000 })
}, 60_000)

for (const anchored of [false, true]) {
  test(`shared connection rejects a forged lookup, anchored ${anchored}`, async () => {
    const { wire, params } = await setup({ authorize: true })
    const hubs = createHubRegistry()
    const a = await createDevice({ ...params, hubs })
    cleanup.push(() => a.dispose())
    await (await a.createGroup({ hub: hubURL, anchored })).protocol('app').dispatch('ping')
    const baseStorage = await createMemoryDeviceWorld().open()
    const forgedDID = (await deviceIdentity()).id
    const savedDIDs: Array<string> = []
    const storage = {
      ...baseStorage,
      device: async (scope: MemoryScope) => {
        const port = await baseStorage.device(scope)
        return {
          ...port,
          hubs: {
            ...port.hubs,
            setServerDID: async (input: {
              hubURL: string
              expected: string | null
              serverDID: string
            }) => {
              savedDIDs.push(normalizeDID(input.serverDID))
              return port.hubs.setServerDID(input)
            },
          },
        }
      },
    }
    let honest = false
    let lookups = 0
    const b = await createDevice({
      ...params,
      hubs,
      storage,
      runtime: createRuntime({
        fetch: async () => {
          lookups++
          return Response.json({ did: honest ? wire.identity.id : forgedDID, protocols: {} })
        },
      }),
    })
    cleanup.push(() => b.dispose())
    let completed = false
    const creating = b.createGroup({ hub: hubURL, anchored }).then((group) => {
      completed = true
      return group
    })
    await waitFor(() => expect(lookups).toBeGreaterThan(1), { timeout: 20_000 })
    const records = await storage.device(storage.base)
    expect(await records.hubs.getServerDID(hubURL)).toBeNull()
    for (const record of await records.groups.list()) expect(record.source).toBeNull()
    if (anchored) expect(completed).toBe(false)
    honest = true
    const group = await creating
    await group.protocol('app').dispatch('ping')
    expect(normalizeDID((await records.hubs.getServerDID(hubURL)) ?? '')).toBe(
      normalizeDID(wire.identity.id),
    )
    expect(savedDIDs).not.toContain(normalizeDID(forgedDID))
  }, 30_000)
}

for (const kind of ['local', 'unanchored', 'anchored'] as const) {
  test(`duplicate ${kind} creation preserves the first operation`, async () => {
    const { params } = await setup({ authorize: true })
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    let effects = 0
    const device = await createDevice({
      ...params,
      hooks: {
        joined: async () => {
          effects++
          entered.resolve()
          await release.promise
        },
      },
    })
    cleanup.push(() => device.dispose())
    const input =
      kind === 'local'
        ? { groupID: 'same' }
        : { groupID: 'same', hub: hubURL, anchored: kind === 'anchored' }
    const first = device.createGroup(input)
    await entered.promise
    let conflict: unknown
    const second = device.createGroup(input).catch((error: unknown) => {
      conflict = error
    })
    try {
      await waitFor(() => expect(conflict).toBeInstanceOf(GroupRecordConflictError))
    } finally {
      release.resolve()
    }
    const group = await first
    await second
    await expect(device.createGroup(input)).rejects.toBeInstanceOf(GroupRecordConflictError)
    expect(effects).toBe(1)
    await group.protocol('app').dispatch('ping')
  }, 30_000)
}

for (const closing of [false, true]) {
  test(`overlapping hub retries share a restart, disposing ${closing}`, async () => {
    let allow = false
    const { params } = await setup({ authorize: () => allow })
    const hubs = createHubRegistry()
    const leases: Array<{ dispose: () => Promise<void> }> = []
    const signals: Array<AbortSignal> = []
    const device = await createDevice({
      ...params,
      hubs: {
        acquire: (input) => {
          const lease = hubs.acquire(input)
          const dispose = vi.fn(() => lease.dispose())
          leases.push({ dispose })
          return {
            ...lease,
            get connectionGate() {
              return lease.connectionGate
            },
            get connected() {
              return lease.connected
            },
            get chain() {
              return lease.chain
            },
            dispose,
          }
        },
      },
      handlers: ({ signal }) => {
        signals.push(signal)
        return handlers()
      },
    })
    cleanup.push(() => device.dispose())
    const group = await device.createGroup({ hub: hubURL, anchored: false })
    await waitFor(() => expect(device.failedGroups()).toHaveLength(1), { timeout: 20_000 })
    const cause = device.failedGroups()[0]?.error
    await expect(group.protocol('app').dispatch('ping')).rejects.toBe(cause)
    await waitFor(() => expect(leases[0]?.dispose).toHaveBeenCalledOnce(), { timeout: 20_000 })
    allow = true
    const retries = [device.retryHubs(), device.retryHubs()]
    if (closing) {
      const settled = Promise.allSettled(retries)
      await waitFor(() => expect(signals).toHaveLength(1))
      await device.dispose()
      await settled
    } else {
      await Promise.all(retries)
      await group.protocol('app').dispatch('ping')
      expect(signals).toHaveLength(1)
      await device.dispose()
    }
    expect(signals.every((signal) => signal.aborted)).toBe(true)
    for (const lease of leases) expect(lease.dispose).toHaveBeenCalledOnce()
    await expect(group.protocol('app').dispatch('ping')).rejects.toThrow('Device is disposed')
  }, 60_000)
}

test('a rejecting lease shutdown does not poison retry', async () => {
  let allow = false
  const { params } = await setup({ authorize: () => allow })
  const hubs = createHubRegistry()
  let first = true
  const device = await createDevice({
    ...params,
    hubs: {
      acquire: (input) => {
        const lease = hubs.acquire(input)
        return {
          ...lease,
          get connectionGate() {
            return lease.connectionGate
          },
          get connected() {
            return lease.connected
          },
          get chain() {
            return lease.chain
          },
          dispose: async () => {
            await lease.dispose()
            if (first) {
              first = false
              throw new Error('dispose boom')
            }
          },
        }
      },
    },
  })
  cleanup.push(() => device.dispose())
  const group = await device.createGroup({ hub: hubURL, anchored: false })
  await waitFor(() => expect(device.failedGroups()).toHaveLength(1), { timeout: 20_000 })
  allow = true
  await device.retryHubs()
  await group.protocol('app').dispatch('ping')
  await waitFor(() => expect(device.failedGroups()).toEqual([]))
}, 30_000)
