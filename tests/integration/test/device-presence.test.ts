import { createDevice, type PresenceProfile } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const profile: PresenceProfile = {
  label: 'device',
  availability: 'interactive',
  capabilities: [{ protocol: 'chat', version: 1, transports: null }],
}

for (const anchored of [false, true]) {
  test(`presence survives joins, restart, opt out and removal, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const worlds = Array.from({ length: 4 }, () => createMemoryDeviceWorld())
    const identities = await Promise.all(worlds.map(() => deviceIdentity()))
    const open = async (index: number) => {
      const identity = identities[index]
      const world = worlds[index]
      if (identity == null || world == null) throw new Error('Missing fixture')
      const device = await createDevice({
        hubs: unpacedHubs(),
        identity,
        storage: await world.open(),
        presence: index === 3 ? undefined : { ...profile, label: `device-${index}` },
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        protocols: {},
        handlers: () => ({}),
        createHubTransport: () => wire.openTransport(),
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
          signController: async () => null,
        },
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const alice = await open(0)
    const bob = await open(1)
    const carol = await open(2)
    const silent = await open(3)
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
    const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
    await vi.waitFor(
      async () => {
        expect(await a.members.list()).toHaveLength(1)
        expect(await b.members.list()).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const c = await carol.join(await a.invite((await carol.prepareJoin()).request))
    await vi.waitFor(async () => expect(await c.members.list()).toHaveLength(2), {
      timeout: 20_000,
    })
    const earlierTopics = new Set(wire.subscribers.keys())
    if (!anchored) wire.delaySubscriptions(300)
    const s = await silent.join(await a.invite((await silent.prepareJoin()).request))
    await vi.waitFor(
      async () => {
        for (const group of [a, b, c]) {
          expect((await group.snapshot()).members).toHaveLength(4)
          expect(group.health().activation).toBe('active')
        }
        const sharedByAll = [...wire.subscribers].filter(
          ([topicID, members]) => !earlierTopics.has(topicID) && members.size === worlds.length,
        )
        expect(sharedByAll).toHaveLength(1)
        expect(await s.members.list()).toHaveLength(3)
      },
      { timeout: 20_000 },
    )
    wire.delaySubscriptions(0)
    expect(await a.members.query({ timeoutMs: 3000 })).toHaveLength(2)
    expect(await a.members.query({ protocols: ['unknown'], timeoutMs: 100 })).toEqual([])
    await bob.setPresence(null)
    expect(await a.members.query({ timeoutMs: 3000 })).toHaveLength(1)
    expect(await a.members.list()).toHaveLength(2)
    await bob.dispose()
    const restored = await open(1)
    const reopened = restored.group(a.id)
    if (reopened == null) throw new Error('Missing restored group')
    expect(await reopened.members.list()).toHaveLength(2)
    await a.remove(carol.did)
    await vi.waitFor(
      async () => {
        expect((await a.members.list()).some((row) => row.memberDID === carol.did)).toBe(false)
        expect((await reopened.members.list()).some((row) => row.memberDID === carol.did)).toBe(
          false,
        )
      },
      { timeout: 10_000 },
    )
    await reopened.forget()
    const world = worlds[1]
    if (world == null) throw new Error('Missing world')
    const storage = await world.open()
    expect(await (await storage.device(storage.base)).presence.listAnnouncements(a.id)).toEqual([])
  }, 60_000)
}

test('a hundred real reconnects and restarts keep one announcement', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  let connection = wire.connect(identity)
  const open = async () =>
    createDevice({
      identity,
      storage,
      presence: profile,
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      hubs: { acquire: () => connection.adapter },
    })
  let device = await open()
  cleanup.push(() => device.dispose())
  let group = await device.createGroup({ hub: 'https://hub.example/', anchored: false })
  const groupID = group.id
  await vi.waitFor(
    async () => {
      expect(
        await (await storage.device(storage.base)).presence.listAnnouncements(groupID),
      ).toHaveLength(1)
      expect(await (await storage.group(storage.base, groupID)).appOutbox.list()).toEqual([])
    },
    { timeout: 20_000 },
  )
  const publications = wire.publicationAttempts.length
  for (let index = 0; index < 100; index++) {
    await connection.goOffline()
    await connection.goOnline()
    await vi.waitFor(() => {
      expect(group.health().hub).toBe('connected')
      expect(group.health().blocked).toBeNull()
    })
  }
  expect(wire.publicationAttempts).toHaveLength(publications)
  for (let index = 0; index < 100; index++) {
    await device.dispose()
    connection = wire.connect(identity)
    device = await open()
    const restored = device.group(groupID)
    if (restored == null) throw new Error('Missing group')
    group = restored
    await vi.waitFor(() => expect(group.health().blocked).toBeNull())
  }
  expect(wire.publicationAttempts).toHaveLength(publications)
}, 120_000)

test('an announcement waits for a group that activates after it has settled', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const connection = wire.connect(identity)
  const chain = connection.adapter.chain
  if (chain == null) throw new Error('Missing chain')
  const gate = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  const params = {
    identity,
    storage,
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    controllerSigner: {
      controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
      signController: async () => null,
    },
    hubs: { acquire: () => connection.adapter },
  }
  const device = await createDevice(params)
  cleanup.push(() => device.dispose())
  const prove = chain.prove.bind(chain)
  chain.prove = async (request) => {
    entered.resolve()
    await gate.promise
    return prove(request)
  }
  const group = await device.createGroup({ hub: 'https://hub.example/' })
  await device.setPresence({ label: 'late', availability: 'mobile', capabilities: [] })
  await entered.promise
  await new Promise((resolve) => setTimeout(resolve, 300))
  expect(group.health().activation).toBe('pending')
  const announced = async () =>
    (await (await storage.device(storage.base)).presence.listAnnouncements(group.id)).length
  expect(await announced()).toBe(0)
  gate.resolve()
  await vi.waitFor(() => expect(group.health().activation).toBe('active'), { timeout: 10_000 })
  await vi.waitFor(async () => expect(await announced()).toBe(1), { timeout: 10_000 })
})

test.each(['inviter', 'other member'] as const)(
  'a new member learns about others when the hub is slow to activate the new epoch for the %s',
  async (slow) => {
    const wire = wireFixture(cleanup, { authorize: () => true })
    const open = async (label: string) => {
      const identity = await deviceIdentity()
      const connection = wire.connect(identity)
      const chain = connection.adapter.chain
      if (chain == null) throw new Error('Missing chain')
      const { info, prove } = chain
      const delay = async () => {
        if (label === slow) await new Promise((resolve) => setTimeout(resolve, 300))
      }
      chain.info = async (request) => {
        await delay()
        return info.call(chain, request)
      }
      chain.prove = async (request) => {
        await delay()
        return prove.call(chain, request)
      }
      const device = await createDevice({
        identity,
        storage: await createMemoryDeviceWorld().open(),
        presence: { label, availability: 'mobile', capabilities: [] },
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        protocols: {},
        handlers: () => ({}),
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
          signController: async () => null,
        },
        hubs: { acquire: () => connection.adapter },
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const inviter = await open('inviter')
    const other = await open('other member')
    const joining = await open('joining')
    const a = await inviter.createGroup({ hub: 'https://hub.example/' })
    const b = await other.join(await a.invite((await other.prepareJoin()).request))
    await vi.waitFor(
      async () => {
        expect(await a.members.list()).toHaveLength(1)
        expect(await b.members.list()).toHaveLength(1)
      },
      { timeout: 10_000 },
    )
    const c = await joining.join(await a.invite((await joining.prepareJoin()).request))
    await vi.waitFor(async () => expect(await c.members.list()).toHaveLength(2), {
      timeout: 10_000,
    })
  },
  40_000,
)

test('a crash before the announcement to a new member is repaired after a restart', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const world = createMemoryDeviceWorld()
  const identity = await deviceIdentity()
  const open = async (params: Partial<Parameters<typeof createDevice>[0]> = {}) => {
    const device = await createDevice({
      hubs: unpacedHubs(),
      identity,
      storage: await world.open(),
      presence: { label: 'alice', availability: 'mobile', capabilities: [] },
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
      ...params,
    })
    cleanup.push(() => device.dispose())
    return device
  }
  const alice = await open()
  const bob = await open({
    identity: await deviceIdentity(),
    storage: await createMemoryDeviceWorld().open(),
    presence: undefined,
  })
  const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
  const storage = await world.open()
  const own = async () =>
    (await (await storage.device(storage.base)).presence.listAnnouncements(a.id)).length
  await vi.waitFor(async () => expect(await own()).toBe(1), { timeout: 10_000 })
  const invite = await a.invite((await bob.prepareJoin()).request)
  await alice.dispose()
  expect(await own()).toBe(0)
  const b = await bob.join(invite)
  await open()
  await vi.waitFor(async () => expect(await b.members.list()).toHaveLength(1), { timeout: 10_000 })
}, 25_000)

test.each([false, true])(
  'presence storage that fails or hangs does not stop groups or outlive the device: selected services=%s',
  async (selects) => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const world = createMemoryDeviceWorld()
    const identity = await deviceIdentity()
    let mode: 'ok' | 'fail' | 'hold' = 'ok'
    const gate = Promise.withResolvers<void>()
    let reads = 0
    const open = async () => {
      const storage = await world.open()
      const device = await createDevice({
        hubs: unpacedHubs(),
        identity,
        storage: {
          ...storage,
          device: async (scope) => {
            const records = await storage.device(scope)
            return {
              ...records,
              presence: {
                ...records.presence,
                listAnnouncements: async (groupID) => {
                  if (mode === 'fail') throw new Error('Presence storage')
                  if (mode === 'hold') await gate.promise
                  reads++
                  return records.presence.listAnnouncements(groupID)
                },
              },
            }
          },
        },
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        protocols: {},
        ...(selects ? { servicesFor: () => ({ protocols: [] }) } : {}),
        presence: { label: 'Phone', availability: 'mobile', capabilities: [] },
        handlers: () => ({}),
        createHubTransport: () => wire.openTransport(),
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const first = await open()
    const { id } = await first.createGroup({ hub: 'https://hub.example/', anchored: false })
    await first.dispose()
    mode = 'fail'
    const second = await open()
    await vi.waitFor(() => expect(second.group(id)?.health().activation).toBe('active'))
    await second.dispose()
    mode = 'hold'
    const third = await open()
    await vi.waitFor(() => expect(third.group(id)?.health().activation).toBe('active'))
    let disposed = false
    const disposing = third.dispose().then(() => {
      disposed = true
    })
    await new Promise((resolve) => setTimeout(resolve, 200))
    expect(disposed).toBe(false)
    gate.resolve()
    await disposing
    const after = reads
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(reads).toBe(after)
  },
  25_000,
)

test('a member that rejoins is known to those who joined while it was away', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const open = async (label: string) => {
    const identity = await deviceIdentity()
    const connection = wire.connect(identity)
    const device = await createDevice({
      identity,
      storage: await createMemoryDeviceWorld().open(),
      presence: { label, availability: 'mobile', capabilities: [] },
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      hubs: { acquire: () => connection.adapter },
    })
    cleanup.push(() => device.dispose())
    return { device, connection }
  }
  const { device: alice } = await open('alice')
  const { device: bob, connection } = await open('bob')
  const { device: carol } = await open('carol')
  const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
  const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
  await vi.waitFor(async () => expect(await a.members.list()).toHaveLength(1), { timeout: 10_000 })
  const pending = await bob.prepareJoin()
  await connection.goOffline()
  await a.remove(bob.did)
  const c = await carol.join(await a.invite((await carol.prepareJoin()).request))
  expect(await bob.join(await a.invite(pending.request))).toBe(b)
  await connection.goOnline()
  await vi.waitFor(
    async () => {
      const labels = (await c.members.list()).map(({ profile }) => profile.label)
      expect(labels.sort()).toEqual(['alice', 'bob'])
    },
    { timeout: 10_000 },
  )
}, 40_000)
