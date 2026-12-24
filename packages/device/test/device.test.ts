import { createMultiKeyIdentity } from '@kokuin/token'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { encodeGroupAnchor, signLedgerEntry } from '@kumiai/mls'
import { createLedgerEntrySlot, GroupHandleRegistry } from '@kumiai/mls-rpc'
import { createRealGroupFactory, type MemoryScope, type RealMember } from '@kumiai/mls-rpc-testing'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createDevice } from '../src/device.js'
import { GroupRecordConflictError } from '../src/errors.js'
import * as loadingModule from '../src/group-loading.js'
import { createDeviceGroupLoader, type GroupLoaderParams } from '../src/group-loading.js'
import * as registryModule from '../src/group-registry.js'
import { createDeviceGroupRegistry } from '../src/group-registry.js'
import * as runtimeModule from '../src/group-runtime.js'
import * as connections from '../src/hub-connections.js'
import * as snapshots from '../src/snapshot.js'
import { createUnconfirmedStorage } from './fixtures/unconfirmed-storage.js'

const protocols = { app: { ping: { type: 'event' as const, retain: 'log' as const } } }
const handlers = () => ({ app: { ping: async () => {} } })

test('creates, dispatches, restores, and refuses another owner', async () => {
  const world = createMemoryDeviceWorld()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const runtime = createRuntime()
  const storage = await world.open()
  const device = await createDevice({ identity, runtime, storage, protocols, handlers })
  const group = await device.createGroup({ groupID: 'local' })
  const surface = group.protocol('app')
  await surface.dispatch('ping')
  expect((await group.snapshot()).members).toHaveLength(1)
  expect(device.groups()).toEqual([group])
  await device.dispose()
  await expect(surface.dispatch('ping')).rejects.toThrow('disposed')
  const reopened = await createDevice({
    identity,
    runtime,
    storage: await world.open(),
    protocols,
    handlers,
  })
  expect(reopened.failedGroups()).toEqual([])
  expect((await reopened.group('local')?.snapshot())?.groupID).toBe('local')
  await reopened.group('local')?.protocol('app').dispatch('ping')
  await reopened.dispose()
  await expect(
    createDevice({
      identity: await createMultiKeyIdentity({
        writeSeed: crypto.getRandomValues(new Uint8Array(32)),
        authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
        agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
      }),
      runtime,
      storage: await world.open(),
      protocols,
      handlers,
    }),
  ).rejects.toThrow()
})

test('creation and joined effects share a crash boundary', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const runtime = createRuntime()
  let boundaries = 0
  for (let boundary = 0; boundary <= boundaries; boundary++) {
    const world = createMemoryDeviceWorld()
    const base = await world.open()
    const crash = createCrashingStorage(base)
    const storage = crash.storage
    const device = await createDevice({
      identity,
      runtime,
      storage,
      protocols,
      handlers,
      hooks: {
        joined: async (tx) => {
          await (await storage.device(tx)).hubs.setServerDID({
            hubURL: 'https://effect.example',
            expected: null,
            serverDID: 'joined',
          })
        },
      },
    })
    const initial = crash.writes()
    if (boundary > 0) crash.crashAfter(boundary)
    await device.createGroup({ groupID: 'crash-create' }).catch(() => {})
    if (boundary === 0) {
      boundaries = crash.writes() - initial
      await device.dispose()
    }
    const reopened = await world.open()
    const records = await reopened.device(reopened.base)
    const group = await records.groups.get('crash-create')
    const effect = await records.hubs.getServerDID('https://effect.example')
    expect(group != null).toBe(effect === 'joined')
    const state = await (await reopened.store(reopened.base)).get('crash-create')
    expect(state != null && !state.deleted).toBe(group != null)
  }
  expect(boundaries).toBeGreaterThan(0)
})

test('isolates a corrupt active group and lists removed groups without a peer', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const runtime = createRuntime()
  const device = await createDevice({ identity, runtime, storage, protocols, handlers })
  await device.createGroup({ groupID: 'good' })
  await device.createGroup({ groupID: 'removed' })
  await device.dispose()
  const records = (await storage.device(storage.base)).groups
  const removed = await records.get('removed')
  if (removed == null) throw new Error('Missing record')
  await records.replace({ ...removed, status: 'removed' })
  await records.insert({ ...removed, groupID: 'broken', status: 'active' })
  const reopened = await createDevice({ identity, runtime, storage, protocols, handlers })
  expect(reopened.failedGroups().map((entry) => entry.groupID)).toEqual(['broken'])
  const group = reopened.group('removed')
  if (group == null) throw new Error('Missing removed group')
  await expect(group.protocol('app').dispatch('ping')).rejects.toThrow('no active peer')
  expect(group.status).toBe('removed')
  await group.forget()
  await reopened.forget('broken')
  expect(reopened.failedGroups()).toEqual([])
  expect(reopened.groups().map((entry) => entry.id)).toEqual(['good'])
  await reopened.dispose()
})

test.each(['device/private', 'kumiai/private'])('refuses reserved protocol %s', async (name) => {
  const storage = await createMemoryDeviceWorld().open()
  await expect(
    createDevice({
      identity: await createMultiKeyIdentity({
        writeSeed: crypto.getRandomValues(new Uint8Array(32)),
        authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
        agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
      }),
      runtime: createRuntime(),
      storage,
      protocols: { [name]: {} },
      handlers: () => ({}),
    }),
  ).rejects.toThrow('Reserved protocol')
})

test('joined runs before publication and throwing event listeners are isolated', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  let hooked = false
  const device = await createDevice({
    identity,
    runtime: createRuntime(),
    storage,
    protocols,
    handlers,
    hooks: {
      joined: async (tx) => {
        expect(storage.isTransactionBound(tx)).toBe(true)
        hooked = true
      },
    },
  })
  let delivered = 0
  device.events.on('groupJoined', () => {
    throw new Error('listener failed')
  })
  device.events.on('groupJoined', () => {
    expect(hooked).toBe(true)
    delivered++
  })
  await device.createGroup()
  expect(delivered).toBe(1)
  await device.dispose()
})

test('shutdown waits for a running creation hook and refuses new work', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const device = await createDevice({
    identity,
    runtime: createRuntime(),
    storage,
    protocols,
    handlers,
    hooks: {
      joined: async () => {
        entered.resolve()
        await release.promise
      },
    },
  })
  const creating = device.createGroup({ groupID: 'closing' })
  const rejected = expect(creating).rejects.toThrow('disposed')
  await entered.promise
  let disposed = false
  const closing = device.dispose().then(() => {
    disposed = true
  })
  await expect(device.createGroup()).rejects.toThrow('disposed')
  await new Promise((resolve) => setTimeout(resolve, 10))
  expect(disposed).toBe(false)
  release.resolve()
  await rejected
  await closing
  expect(disposed).toBe(true)
  const calls = [
    vi.spyOn(storage, 'device'),
    vi.spyOn(storage, 'group'),
    vi.spyOn(storage, 'store'),
    vi.spyOn(storage, 'withTransaction'),
  ]
  await new Promise((resolve) => setTimeout(resolve, 1000))
  for (const call of calls) expect(call).not.toHaveBeenCalled()
})

const settling = { timeout: 20_000 }
const waitFor: typeof vi.waitFor = (callback, options) =>
  vi.waitFor(callback, {
    ...(typeof options === 'number' ? { interval: options } : options),
    timeout: 20_000,
  })
for (const action of ['retry', 'drop', 'bulk', 'twice', 'signal'] as const) {
  test(`durable delivery handles ${action}`, async () => {
    const real = await createRealGroupFactory(createLedgerEntrySlot)(1, `delivery-${action}`)
    const recipient = real.members[0]
    if (recipient == null) throw new Error('Missing recipient')
    const sharedStorage = await createMemoryDeviceWorld().open()
    const shared = (await sharedStorage.group(sharedStorage.base, real.committer.handle.groupID))
      .localLog
    const logSource = `loopback:${await shared.storeID()}`
    const setup = async (member: RealMember) => {
      const base = await createMemoryDeviceWorld().open()
      const storage = {
        ...base,
        group: async (scope: MemoryScope, groupID: string) => ({
          ...(await base.group(scope, groupID)),
          localLog: shared,
        }),
      }
      await (await storage.device(storage.base)).groups.insert({
        groupID: member.handle.groupID,
        revision: 0,
        status: 'active',
        membership: 0,
        anchored: false,
        anchor: encodeGroupAnchor(member.handle.anchor),
        hubStoreID: null,
        designatedHubURL: null,
        source: { logSource, hubURL: null, hubStoreID: null },
        hubChange: null,
        installedPublishID: null,
        receipts: [],
      })
      const registry = createDeviceGroupRegistry({ storage, runtime: createRuntime() })
      await registry.seed({ groupID: member.handle.groupID, handle: member.handle, cause: 'join' })
      await registry.registry.dispose()
      return storage
    }
    let failing = true
    let attempts = 0
    const entered = Promise.withResolvers<void>()
    let delivered = 0
    const receiverStorage = await setup(recipient)
    const receiver = await createDevice({
      identity: recipient.identity,
      runtime: createRuntime(),
      storage: receiverStorage,
      protocols,
      handlers: ({ signal }) => ({
        app: {
          ping: async () => {
            attempts++
            if (action === 'signal') {
              entered.resolve()
              await new Promise<void>((resolve) => {
                if (signal.aborted) resolve()
                else signal.addEventListener('abort', () => resolve(), { once: true })
              })
              return
            }
            if (action === 'twice' && attempts <= 2) throw new Error('try again')
            if (failing && action !== 'bulk' && action !== 'twice')
              throw new Error('handler failed')
            delivered++
          },
        },
      }),
    })
    const senderStorage = await setup(real.committer)
    const sender = await createDevice({
      identity: real.committer.identity,
      runtime: createRuntime(),
      storage: senderStorage,
      protocols,
      handlers,
    })
    const receiving = receiver.group(real.committer.handle.groupID)
    const sending = sender.group(real.committer.handle.groupID)
    if (receiving == null || sending == null) throw new Error('Missing device group')
    const ports = await receiverStorage.group(receiverStorage.base, receiving.id)
    await receiving.retryDelivery()
    if (action === 'bulk') {
      const transactions = [
        vi.spyOn(receiverStorage, 'withTransaction'),
        vi.spyOn(senderStorage, 'withTransaction'),
      ]
      const comparison = vi.spyOn(snapshots, 'compareSnapshots')
      await Promise.all(Array.from({ length: 100 }, () => sending.protocol('app').dispatch('ping')))
      await waitFor(async () => {
        await receiving.retryDelivery()
        expect(delivered).toBe(100)
      }, settling)
      for (const transaction of transactions) expect(transaction).not.toHaveBeenCalled()
      expect(comparison).not.toHaveBeenCalled()
      comparison.mockRestore()
      for (const transaction of transactions) transaction.mockRestore()
      await sender.dispose()
      await receiver.dispose()
      return
    }
    if (action === 'signal') {
      await sending.protocol('app').dispatch('ping')
      let delivery = Promise.resolve()
      await waitFor(() => {
        if (attempts === 0) delivery = receiving.retryDelivery()
        expect(attempts).toBe(1)
      }, settling)
      await entered.promise
      await receiver.dispose()
      await delivery
      await sender.dispose()
      return
    }
    if (action === 'twice') {
      await sending.protocol('app').dispatch('ping')
      await waitFor(async () => {
        await receiving.retryDelivery()
        expect(delivered).toBe(1)
      }, settling)
      expect(attempts).toBe(3)
      expect(receiving.stalledFrames()).toEqual([])
      await sender.dispose()
      await receiver.dispose()
      return
    }
    await sending.protocol('app').dispatch('ping')
    await waitFor(async () => {
      await receiving.retryDelivery()
      expect(await ports.pendingFrames.list()).toHaveLength(1)
    }, settling)
    const record = (await ports.pendingFrames.list())[0]
    if (record == null) throw new Error('Missing pending frame')
    if (action === 'retry') {
      failing = false
      await receiving.retryDelivery()
      await waitFor(() => expect(delivered).toBe(1), settling)
    } else {
      await expect(
        receiving.dropFrame({ ...record.frame, source: logSource, membership: 0 }),
      ).rejects.toThrow('Unknown stalled frame')
      expect(await ports.pendingFrames.list()).toHaveLength(1)
      failing = false
      await receiving.retryDelivery()
      await waitFor(() => expect(delivered).toBe(1), settling)
    }
    expect(await ports.pendingFrames.list()).toHaveLength(0)
    expect(receiving.stalledFrames()).toEqual([])
    await sender.dispose()
    await receiver.dispose()
  }, 30_000)
}

test('creation ledger entries and joined app data survive restart, and duplicate creation conflicts', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const appData = new Uint8Array([3, 4])
  let refuse = true
  let effects = 0
  const params = {
    identity,
    storage,
    runtime: createRuntime(),
    protocols,
    handlers,
    hooks: {
      joined: async (tx: MemoryScope, event: { appData?: Uint8Array }) => {
        expect(event.appData).toEqual(appData)
        await (await storage.device(tx)).hubs.setServerDID({
          hubURL: 'https://created.example',
          expected: null,
          serverDID: 'created',
        })
        if (refuse) throw new Error('refused creation')
        storage.onCommit(tx, () => {
          effects++
        })
      },
    },
  }
  const device = await createDevice(params)
  const create = () =>
    device.createGroup({
      groupID: 'ledger-create',
      appData,
      ledgerEntries: async (snapshot) => [
        await signLedgerEntry({
          identity,
          entry: {
            type: 'app.initial',
            groupID: snapshot.groupID,
            subject: identity.id,
            value: 'initial',
          },
        }),
      ],
    })
  await expect(create()).rejects.toThrow('refused creation')
  expect(await (await storage.device(storage.base)).groups.get('ledger-create')).toBeNull()
  expect(
    await (await storage.device(storage.base)).hubs.getServerDID('https://created.example'),
  ).toBeNull()
  refuse = false
  const group = await create()
  expect(effects).toBe(1)
  expect((await group.snapshot()).ledger).toHaveLength(1)
  await expect(create()).rejects.toBeInstanceOf(GroupRecordConflictError)
  await device.dispose()
  const reopened = await createDevice(params)
  expect((await reopened.group('ledger-create')?.snapshot())?.ledger).toHaveLength(1)
  expect(effects).toBe(1)
  await reopened.dispose()
})

test('an active local group starts no storage calls, timers or listeners for one second after disposal', async () => {
  const base = await createMemoryDeviceWorld().open()
  const observations: Array<() => number> = []
  const record = (value: object): void => {
    for (const member of Object.values(value)) {
      if (vi.isMockFunction(member)) observations.push(() => member.mock.calls.length)
      else if (member != null && typeof member === 'object') record(member)
    }
  }
  const track = <TValue extends object>(value: TValue): TValue => {
    const port = vi.mockObject(value, { spy: true })
    record(port)
    return port
  }
  const storage = {
    ...base,
    store: async (scope: MemoryScope) => track(await base.store(scope)),
    device: async (scope: MemoryScope) => track(await base.device(scope)),
    group: async (scope: MemoryScope, groupID: string) => track(await base.group(scope, groupID)),
  }
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const device = await createDevice({
    identity,
    runtime: createRuntime(),
    storage,
    protocols,
    handlers,
  })
  await device.createGroup()
  await device.dispose()
  const before = observations.map((calls) => calls())
  const wait = setTimeout.bind(globalThis)
  const spies = [
    vi.spyOn(storage, 'device'),
    vi.spyOn(storage, 'group'),
    vi.spyOn(storage, 'store'),
    vi.spyOn(storage, 'withTransaction'),
    vi.spyOn(globalThis, 'setTimeout'),
    vi.spyOn(globalThis, 'setInterval'),
    vi.spyOn(EventTarget.prototype, 'addEventListener'),
  ]
  await new Promise((resolve) => wait(resolve, 1000))
  const counts = spies.map((spy) => spy.mock.calls.length)
  for (const spy of spies) spy.mockRestore()
  expect(counts).toEqual(spies.map(() => 0))
  expect(observations.map((calls) => calls())).toEqual(before)
})

test('returns a stored creation whose peer fails and clears failure after a successful start', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  let fail = true
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols,
    handlers: () => {
      if (fail) throw new Error('peer failed')
      return handlers()
    },
  })
  const failed = vi.fn()
  device.events.on('groupFailed', failed)
  const group = await device.createGroup({ groupID: 'stored' })
  await waitFor(() => expect(device.failedGroups()).toHaveLength(1))
  expect(failed).toHaveBeenCalledOnce()
  expect(device.group('stored')).toBe(group)
  fail = false
  await device.retryHubs()
  await group.protocol('app').dispatch('ping')
  await waitFor(() => expect(device.failedGroups()).toEqual([]))
  await device.dispose()
}, 30_000)

test('returns restored snapshots before peers finish starting', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const params = { identity, storage, runtime: createRuntime(), protocols, handlers }
  const original = await createDevice(params)
  await original.createGroup({ groupID: 'restored' })
  await original.dispose()
  const release = Promise.withResolvers<void>()
  const reopened = await createDevice({
    ...params,
    storage: {
      ...storage,
      group: async (scope, groupID) => {
        await release.promise
        return storage.group(scope, groupID)
      },
    },
  })
  expect((await reopened.group('restored')?.snapshot())?.groupID).toBe('restored')
  release.resolve()
  await reopened.group('restored')?.protocol('app').dispatch('ping')
  await reopened.dispose()
})

test('a throwing handler factory leaves other groups running', async () => {
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const device = await createDevice({
    identity,
    runtime: createRuntime(),
    storage: await createMemoryDeviceWorld().open(),
    protocols,
    handlers: ({ group }) => {
      if (group.id === 'broken-handler') throw new Error('factory failed')
      return handlers()
    },
  })
  try {
    await device.createGroup({ groupID: 'broken-handler' })
    const good = await device.createGroup({ groupID: 'good-handler' })
    await good.protocol('app').dispatch('ping')
    await waitFor(() =>
      expect(device.failedGroups().map(({ groupID }) => groupID)).toEqual(['broken-handler']),
    )
    await good.protocol('app').dispatch('ping')
  } finally {
    await device.dispose()
  }
}, 30_000)

test('shutdown drains peers before disposing hub connections', async () => {
  const entered = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const order: Array<string> = []
  const createGroupRuntime = runtimeModule.createGroupRuntime
  const createConnections = connections.createDeviceHubConnections
  const runtimeSpy = vi.spyOn(runtimeModule, 'createGroupRuntime').mockImplementation((params) => {
    const runtime = createGroupRuntime(params)
    return {
      ...runtime,
      stop: async () => {
        entered.resolve()
        await release.promise
        await runtime.stop()
        order.push('drained')
      },
    }
  })
  const hubSpy = vi
    .spyOn(connections, 'createDeviceHubConnections')
    .mockImplementation((params, onFailure) => {
      const hubs = createConnections(params, onFailure)
      return {
        ...hubs,
        dispose: async () => {
          order.push('leases')
          await hubs.dispose()
        },
      }
    })
  try {
    const device = await createDevice({
      identity: await createMultiKeyIdentity({
        writeSeed: crypto.getRandomValues(new Uint8Array(32)),
        authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
        agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
      }),
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime(),
      protocols,
      handlers,
    })
    const group = await device.createGroup()
    await group.protocol('app').dispatch('ping')
    const closing = device.dispose()
    await entered.promise
    expect(order).toEqual([])
    release.resolve()
    await closing
    expect(order).toEqual(['drained', 'leases'])
  } finally {
    release.resolve()
    runtimeSpy.mockRestore()
    hubSpy.mockRestore()
  }
})

test('retry loads a group after a transient state read failure', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const params = { identity, storage, runtime: createRuntime(), protocols, handlers }
  const first = await createDevice(params)
  await first.createGroup({ groupID: 'retry-load' })
  await first.dispose()
  let fail = true
  const reopened = await createDevice({
    ...params,
    storage: {
      ...storage,
      store: async (scope) => {
        const store = await storage.store(scope)
        return {
          ...store,
          get: async (groupID) => {
            if (fail) {
              fail = false
              throw new Error('transient read')
            }
            return store.get(groupID)
          },
        }
      },
    },
  })
  try {
    expect(reopened.failedGroups()).toHaveLength(1)
    await reopened.retryHubs()
    await waitFor(() => expect(reopened.groups()).toHaveLength(1), settling)
    await reopened.group('retry-load')?.protocol('app').dispatch('ping')
    await waitFor(() => expect(reopened.failedGroups()).toEqual([]), settling)
  } finally {
    await reopened.dispose()
  }
}, 30_000)

test('a committed creation survives a later state read failure', async () => {
  const base = await createMemoryDeviceWorld().open()
  let committed = false
  let fail = true
  const storage = base
  const createRegistry = createDeviceGroupRegistry
  const registrySpy = vi
    .spyOn(registryModule, 'createDeviceGroupRegistry')
    .mockImplementation((params) => {
      const registry = createRegistry(params)
      return {
        ...registry,
        snapshot: async (groupID) => {
          if (committed && fail) {
            fail = false
            throw new Error('post commit read')
          }
          return registry.snapshot(groupID)
        },
      }
    })
  const device = await createDevice({
    identity: await createMultiKeyIdentity({
      writeSeed: crypto.getRandomValues(new Uint8Array(32)),
      authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
      agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
    }),
    storage,
    runtime: createRuntime(),
    protocols,
    handlers,
    hooks: {
      joined: async (tx) =>
        storage.onCommit(tx, () => {
          committed = true
        }),
    },
  })
  try {
    const group = await device.createGroup({ groupID: 'committed' })
    expect(group.id).toBe('committed')
    await waitFor(() => expect(device.failedGroups()).toHaveLength(1), settling)
    await device.retryHubs()
    await group.protocol('app').dispatch('ping')
  } finally {
    await device.dispose()
    registrySpy.mockRestore()
  }
}, 30_000)

for (const error of [
  new GroupRecordConflictError('failed-group'),
  new Error('failed', { cause: { fn: () => {} } }),
]) {
  test(`listeners retain ${error.constructor.name} on every failure event`, async () => {
    let publish: GroupLoaderParams<MemoryScope, typeof protocols>['emit'] | undefined
    const loader = createDeviceGroupLoader
    const spy = vi.spyOn(loadingModule, 'createDeviceGroupLoader').mockImplementation((params) => {
      publish = params.emit
      return loader(params)
    })
    const device = await createDevice({
      identity: await createMultiKeyIdentity({
        writeSeed: crypto.getRandomValues(new Uint8Array(32)),
        authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
        agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
      }),
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime(),
      protocols,
      handlers,
    })
    try {
      const failed = vi.fn()
      const status = vi.fn()
      const stalled = vi.fn()
      device.events.on('groupFailed', failed)
      device.events.on('hubStatus', status)
      device.events.on('deliveryStalled', stalled)
      if (publish == null) throw new Error('Missing event publisher')
      publish('groupFailed', { groupID: 'failed-group', error })
      publish('hubStatus', {
        hubURL: 'https://hub.example/',
        status: { type: 'disconnected', error },
      })
      publish('deliveryStalled', {
        groupID: 'failed-group',
        protocol: 'app',
        topicID: 'topic',
        position: '1',
        error,
      })
      expect(failed).toHaveBeenCalledOnce()
      expect(status).toHaveBeenCalledOnce()
      expect(stalled).toHaveBeenCalledOnce()
      expect(failed.mock.calls[0]?.[0].error).toBe(error)
      expect(status.mock.calls[0]?.[0].status.error).toBe(error)
      expect(stalled.mock.calls[0]?.[0].error).toBe(error)
    } finally {
      await device.dispose()
      spy.mockRestore()
    }
  })
}

test('forget removes a group transactionally and invalidates retained surfaces', async () => {
  const storage = await createMemoryDeviceWorld().open()
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  let refuse = true
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime(),
    protocols,
    handlers,
    hooks: {
      forgotten: async () => {
        if (refuse) throw new Error('hook refused')
      },
    },
  })
  try {
    const group = await device.createGroup()
    const surface = group.protocol('app')
    expect(group.status).toBe('active')
    await expect(device.forget(group.id)).rejects.toThrow('hook refused')
    expect(group.status).toBe('active')
    await surface.dispatch('ping')
    refuse = false
    await device.forget(group.id)
    expect(device.groups()).toEqual([])
    expect(device.group(group.id)).toBeUndefined()
    await expect(group.snapshot()).rejects.toMatchObject({ name: 'GroupForgottenError' })
    await expect(surface.dispatch('ping')).rejects.toMatchObject({ name: 'GroupForgottenError' })
    expect((await (await storage.device(storage.base)).groups.get(group.id))?.status).toBe(
      'forgotten',
    )
  } finally {
    await device.dispose()
  }
}, 30_000)

test('a group whose state cannot be saved before a reload fails until the reload succeeds', async () => {
  const { storage, failCommit } = createUnconfirmedStorage(await createMemoryDeviceWorld().open())
  const identity = await createMultiKeyIdentity({
    writeSeed: crypto.getRandomValues(new Uint8Array(32)),
    authoritySeed: crypto.getRandomValues(new Uint8Array(32)),
    agreementSeed: crypto.getRandomValues(new Uint8Array(32)),
  })
  const StorageErrors = defineErrors('ST', { ROW_INVALID: 'invalid', REPLY_LOST: 'outcomeUnknown' })
  let interrupted = false
  const device = await createDevice({
    identity,
    runtime: createRuntime(),
    storage,
    protocols,
    handlers,
    hooks: {
      stateChanged: async () => {
        if (interrupted) return
        interrupted = true
        failCommit('applied', StorageErrors.create('REPLY_LOST'))
      },
    },
  })
  const failed = Promise.withResolvers<{ groupID: string; error: unknown }>()
  device.events.on('groupFailed', failed.resolve)
  const group = await device.createGroup({ groupID: 'unsaved' })
  const invalid = StorageErrors.create('ROW_INVALID')
  const reload = vi.spyOn(GroupHandleRegistry.prototype, 'reload')
  reload.mockImplementation(() => ({ dropped: Promise.reject(invalid) }))
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app.value', groupID: group.id, subject: identity.id, value: 'one' },
  })
  const committing = group.commitLedger({ tokens: [token] }).catch(() => {})
  expect(await failed.promise).toEqual({ groupID: group.id, error: invalid })
  await committing
  expect(group.health().blocked).toEqual({ reason: 'failed', error: invalid })
  await device.retryHubs()
  await vi.waitFor(() => expect(reload).toHaveBeenCalledTimes(2))
  await vi.waitFor(() =>
    expect(device.failedGroups()).toEqual([{ groupID: group.id, error: invalid }]),
  )
  reload.mockRestore()
  await device.retryHubs()
  await vi.waitFor(() => expect(group.health()).toMatchObject({ running: true, blocked: null }))
  expect((await group.snapshot()).ledger.map((entry) => entry.token)).toContain(token)
  await device.dispose()
})
