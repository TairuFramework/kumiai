import { nobleCrypto } from '@kokuin/crypto'
import { createDevice } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const hubURL = 'https://hub.example/'
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = { app: { ping: { type: 'event' as const, retain: 'log' as const } } }

for (const anchored of [false, true]) {
  test(`three devices join, exchange messages and restart, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const identities = await Promise.all([deviceIdentity(), deviceIdentity(), deviceIdentity()])
    const worlds = identities.map(() => createMemoryDeviceWorld())
    const received = [0, 0, 0]
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      createHubTransport: () => wire.openTransport(),
    }
    const open = async (index: number) => {
      const identity = identities[index]
      const world = worlds[index]
      if (identity == null || world == null) throw new Error('Missing device')
      const device = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity,
        storage: await world.open(),
        handlers: () => ({
          app: {
            ping: async () => {
              received[index] = (received[index] ?? 0) + 1
            },
          },
        }),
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
    const a = await alice.createGroup({ hub: hubURL, anchored })
    await a.protocol('app').dispatch('ping')
    const pending = await bob.prepareJoin()
    const invite = await a.invite(pending.request, {
      permission: 'admin',
      appData: new Uint8Array([5]),
    })
    expect(await bob.readInvite(invite)).toMatchObject({
      groupID: a.id,
      anchored,
      appData: new Uint8Array([5]),
    })
    const [b, repeated] = await Promise.all([bob.join(invite), bob.join(invite)])
    expect(b.id).toBe(repeated.id)
    const carolRequest = await carol.prepareJoin()
    const invitations = await Promise.allSettled([
      a.invite(carolRequest.request),
      b.invite(carolRequest.request),
    ])
    const accepted = invitations.find((result) => result.status === 'fulfilled')
    if (accepted?.status !== 'fulfilled') throw new Error('No invite survived concurrent admins')
    const c = await carol.join(accepted.value)
    await Promise.all([
      a.protocol('app').dispatch('ping'),
      b.protocol('app').dispatch('ping'),
      c.protocol('app').dispatch('ping'),
    ])
    await vi.waitFor(
      () => {
        for (const count of received) expect(count).toBeGreaterThanOrEqual(2)
      },
      { timeout: 20_000 },
    )
    await vi.waitFor(
      () => {
        for (const group of [a, b, c]) expect(group.health().activation).toBe('active')
      },
      { timeout: 20_000 },
    )
    await Promise.all([alice.dispose(), bob.dispose(), carol.dispose()])
    const restored = await Promise.all([open(0), open(1), open(2)])
    for (const device of restored) {
      const group = device.group(a.id)
      if (group == null) throw new Error('Missing restored group')
      expect((await group.snapshot()).members).toHaveLength(3)
      await group.protocol('app').dispatch('ping')
    }
  }, 90_000)
}

for (const anchored of [false, true]) {
  test(`offline join consumes once and starts on reconnect, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const identity = await deviceIdentity()
    const other = await deviceIdentity()
    let offline = false
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: () => ({ app: { ping: async () => {} } }),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
      createHubTransport: () => wire.openTransport(),
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity,
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => alice.dispose())
    const storage = await createMemoryDeviceWorld().open()
    let joined = 0
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: other,
      storage,
      createHubTransport: () => {
        if (offline) throw new Error('offline transport')
        return wire.openTransport()
      },
      hooks: {
        joined: async () => {
          joined++
        },
      },
    })
    cleanup.push(() => bob.dispose())
    const a = await alice.createGroup({ hub: hubURL, anchored })
    const request = await bob.prepareJoin()
    const invite = await a.invite(request.request)
    offline = true
    const b = await bob.join(invite)
    expect((await b.snapshot()).members).toHaveLength(2)
    expect(joined).toBe(1)
    expect((await bob.join(invite)).id).toBe(b.id)
    expect(joined).toBe(1)
    await b.protocol('app').dispatch('ping')
    expect(bob.failedGroups()).toEqual([])
    offline = false
    await bob.retryHubs()
    await vi.waitFor(
      async () =>
        expect(await (await storage.group(storage.base, b.id)).appOutbox.list()).toEqual([]),
      { timeout: 20_000 },
    )
    await a.remove(other.id)
    const cancelled = await bob.prepareJoin()
    await bob.cancelJoin(cancelled.requestID)
    const cancelledInvite = await a.invite(cancelled.request)
    await expect(bob.join(cancelledInvite)).rejects.toMatchObject({ name: 'UnknownJoinError' })
  }, 60_000)
}

for (const anchored of [false, true]) {
  test(`expired requests, cancel races and forgotten repeats, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const aliceIdentity = await deviceIdentity()
    const bobIdentity = await deviceIdentity()
    const storage = await createMemoryDeviceWorld().open()
    let now = Date.now()
    const common = {
      runtime: createRuntime({
        now: () => now,
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: () => ({ app: { ping: async () => {} } }),
      createHubTransport: () => wire.openTransport(),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: aliceIdentity,
      storage: await createMemoryDeviceWorld().open(),
    })
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: bobIdentity,
      storage,
    })
    cleanup.push(
      () => alice.dispose(),
      () => bob.dispose(),
    )
    const group = await alice.createGroup({ hub: hubURL, anchored })
    const pending = await bob.prepareJoin()
    const invite = await group.invite(pending.request)
    const digest = toB64U(await nobleCrypto.blake3({ input: pending.request, dkLen: 32 }))
    const request = await (await storage.device(storage.base)).joins.find(digest)
    if (request?.status !== 'pending') throw new Error('Missing request')
    const currentTime = now
    now = request.join.expiresAt
    await expect(bob.join(invite)).rejects.toMatchObject({ name: 'UnknownJoinError' })
    expect(bob.groups()).toEqual([])
    now = 0
    await expect(bob.join(invite)).rejects.toMatchObject({ name: 'UnknownJoinError' })
    now = currentTime
    const result = await Promise.allSettled([bob.join(invite), bob.cancelJoin(pending.requestID)])
    const joined = result[0]
    if (joined?.status === 'rejected') {
      expect(joined.reason).toMatchObject({ name: 'UnknownJoinError' })
      expect(bob.groups()).toEqual([])
    } else {
      expect(joined?.value.id).toBe(group.id)
      const port = (await storage.device(storage.base)).groups
      const record = await port.get(group.id)
      if (record == null) throw new Error('Missing record')
      expect(await port.replace({ ...record, status: 'forgotten' })).toBe(true)
      await expect(bob.join(invite)).rejects.toMatchObject({ name: 'GroupForgottenError' })
    }
  }, 60_000)
}

for (const anchored of [false, true]) {
  test(`joined group refuses a replacement source, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const aliceIdentity = await deviceIdentity()
    const bobIdentity = await deviceIdentity()
    let offline = false
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: () => ({ app: { ping: async () => {} } }),
      createHubTransport: () => wire.openTransport(),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: aliceIdentity,
      storage: await createMemoryDeviceWorld().open(),
    })
    const storage = await createMemoryDeviceWorld().open()
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: bobIdentity,
      storage,
      createHubTransport: () => {
        if (offline) throw new Error('offline transport')
        return wire.openTransport()
      },
    })
    cleanup.push(
      () => alice.dispose(),
      () => bob.dispose(),
    )
    const group = await alice.createGroup({ hub: hubURL, anchored })
    const invite = await group.invite((await bob.prepareJoin()).request)
    const expectedStore = await wire.store.storeID()
    offline = true
    const joined = await bob.join(invite)
    await alice.dispose()
    await wire.replaceServer()
    offline = false
    await bob.retryHubs()
    await vi.waitFor(() => expect(bob.failedGroups()).toHaveLength(1), { timeout: 20_000 })
    const record = await (await storage.device(storage.base)).groups.get(joined.id)
    expect(record?.source?.hubStoreID).toBe(expectedStore)
    expect(record?.source?.hubStoreID).not.toBe(await wire.store.storeID())
  }, 60_000)
}

for (const race of ['join', 'cancel', 'expiry'] as const) {
  test(`join rechecks storage after opening the Welcome during ${race}`, async () => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const identity = await deviceIdentity()
    const other = await deviceIdentity()
    const storage = await createMemoryDeviceWorld().open()
    let now = Date.now()
    let joined = 0
    const common = {
      runtime: createRuntime({
        now: () => now,
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity,
      storage: await createMemoryDeviceWorld().open(),
    })
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: other,
      storage,
      hooks: {
        joined: async () => {
          joined++
        },
      },
    })
    cleanup.push(
      () => alice.dispose(),
      () => bob.dispose(),
    )
    const group = await alice.createGroup({ hub: hubURL, anchored: false })
    const request = await bob.prepareJoin()
    const invite = await group.invite(request.request)
    const opened = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const original = storage.withTransaction
    let pause = true
    let calls = 0
    storage.withTransaction = async (scope, fn) => {
      calls++
      if (pause) {
        pause = false
        opened.resolve()
        await release.promise
      }
      return await original(scope, fn)
    }
    const pending = bob.join(invite)
    const outcome = pending.then(
      (value) => ({ value }),
      (error: unknown) => ({ error }),
    )
    try {
      await opened.promise
      if (race === 'cancel') await bob.cancelJoin(request.requestID)
      if (race === 'expiry') {
        const digest = toB64U(await nobleCrypto.blake3({ input: request.request, dkLen: 32 }))
        const record = await (await storage.device(storage.base)).joins.find(digest)
        if (record?.status !== 'pending') throw new Error('Missing request')
        now = record.join.expiresAt
      }
      const concurrent = race === 'join' ? bob.join(invite) : undefined
      release.resolve()
      if (concurrent != null) expect((await concurrent).id).toBe(group.id)
      const result = await outcome
      if (race === 'join') {
        expect(result).toMatchObject({ value: { id: group.id } })
        expect(joined).toBe(1)
      } else {
        expect(result).toMatchObject({ error: { name: 'UnknownJoinError' } })
        expect(joined).toBe(0)
        expect(bob.groups()).toEqual([])
        const before = calls
        await expect(bob.join(invite)).rejects.toMatchObject({ name: 'UnknownJoinError' })
        expect(calls).toBe(before)
      }
    } finally {
      release.resolve()
      await outcome
      storage.withTransaction = original
    }
  }, 60_000)
}
