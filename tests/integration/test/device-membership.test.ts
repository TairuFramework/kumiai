import { createDevice } from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { removeMember, signLedgerEntry } from '@kumiai/mls'
import * as rpc from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = { app: { ping: { type: 'event' as const, retain: 'log' as const } } }
const crashMatrix = [
  { operation: 'join', commitPoint: 'seed, request consumption and joined effect transaction' },
  {
    operation: 'rejoin',
    commitPoint: 'membership clearing, seed, request consumption and joined effect transaction',
  },
  {
    operation: 'invite',
    commitPoint: 'accepted commit installation and stateChanged effect transaction',
  },
  {
    operation: 'remove',
    commitPoint: 'accepted commit installation and stateChanged effect transaction',
  },
  {
    operation: 'ledger commit',
    commitPoint: 'accepted commit installation and stateChanged effect transaction',
  },
  {
    operation: 'remote commit',
    commitPoint: 'received state save and stateChanged effect transaction',
  },
  { operation: 'dispatch', commitPoint: 'durable application outbox write' },
  {
    operation: 'forget',
    commitPoint: 'membership clearing, registry tombstone and forgotten effect transaction',
  },
] as const

for (const anchored of [false, true]) {
  test(`removed groups survive restart and rejoin preserves surfaces, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const world = createMemoryDeviceWorld()
    const identity = await deviceIdentity()
    let received = 0
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: () => ({
        app: {
          ping: async () => {
            received++
          },
        },
      }),
      createHubTransport: () => wire.openTransport(),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => alice.dispose())
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
    const open = async () => {
      const device = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity,
        storage: await world.open(),
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const bob = await open()
    const invite = await a.invite((await bob.prepareJoin()).request)
    const b = await bob.join(invite)
    await b.protocol('app').dispatch('ping')
    await a.remove(bob.did)
    await vi.waitFor(() => expect(b.status).toBe('removed'), { timeout: 20_000 })
    await bob.dispose()
    const reopened = await open()
    const removed = reopened.groups().find((group) => group.id === a.id)
    expect(removed?.status).toBe('removed')
    if (removed == null) throw new Error('Removed group missing')
    await removed.forget()
    await expect(reopened.join(invite)).rejects.toMatchObject({ name: 'GroupForgottenError' })
    const rejoined = await reopened.join(await a.invite((await reopened.prepareJoin()).request))
    expect(rejoined === removed).toBe(false)
    await expect(removed.snapshot()).rejects.toMatchObject({ name: 'GroupForgottenError' })
    const held = rejoined.protocol('app')
    await held.dispatch('ping')
    await a.remove(reopened.did)
    await vi.waitFor(() => expect(rejoined.status).toBe('removed'), { timeout: 20_000 })
    const finalInvite = await a.invite((await reopened.prepareJoin()).request)
    const during = held.dispatch('ping').catch(() => {})
    expect(await reopened.join(finalInvite)).toBe(rejoined)
    await during
    const before = received
    await held.dispatch('ping')
    await vi.waitFor(() => expect(received).toBeGreaterThan(before), { timeout: 20_000 })
    expect(rejoined.status).toBe('active')
    await rejoined.forget()
    await expect(held.dispatch('ping')).rejects.toMatchObject({ name: 'GroupForgottenError' })
  }, 90_000)

  for (const row of crashMatrix.filter(
    (entry) =>
      entry.operation === 'rejoin' ||
      entry.operation === 'forget' ||
      entry.operation === 'remote commit' ||
      entry.operation === 'dispatch',
  )) {
    test(`every durable ${row.operation} write respects ${row.commitPoint}, anchored ${anchored}`, async () => {
      let boundaries = 0
      for (let boundary = 0; boundary <= boundaries; boundary++) {
        const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
        const world = createMemoryDeviceWorld()
        const storage = await world.open()
        const crash = createCrashingStorage(storage)
        const identity = await deviceIdentity()
        let delivered = 0
        const common = {
          runtime: createRuntime({
            fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
          }),
          protocols,
          handlers: () => ({
            app: {
              ping: async () => {
                delivered++
              },
            },
          }),
          createHubTransport: () => wire.openTransport(),
          controllerSigner: {
            controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
            signController: async () => null,
          },
        }
        const aliceIdentity = await deviceIdentity()
        const alice = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity: aliceIdentity,
          storage: await createMemoryDeviceWorld().open(),
        })
        const bob = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity,
          storage: crash.storage,
          hooks: {
            stateChanged: async (tx, change) => {
              if (change.cause === 'remoteCommit' && change.ledgerEntries.length > 0) {
                await (await storage.device(tx)).hubs.setServerDID({
                  hubURL: 'remote commit-effect',
                  expected: null,
                  serverDID: 'applied',
                })
              }
            },
            joined: async (tx, event) => {
              if (event.cause === 'rejoin')
                await (await storage.device(tx)).hubs.setServerDID({
                  hubURL: 'rejoin-effect',
                  expected: null,
                  serverDID: 'applied',
                })
            },
            forgotten: async (tx) => {
              await (await storage.device(tx)).hubs.setServerDID({
                hubURL: 'forget-effect',
                expected: null,
                serverDID: 'applied',
              })
            },
          },
        })
        const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
        const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
        await b.protocol('app').dispatch('ping')
        await vi.waitFor(
          async () =>
            expect(await (await storage.group(storage.base, a.id)).appOutbox.list()).toHaveLength(
              0,
            ),
          { timeout: 20_000 },
        )
        let invite: Uint8Array | undefined
        if (row.operation === 'rejoin') {
          await a.remove(bob.did)
          await vi.waitFor(() => expect(b.status).toBe('removed'), { timeout: 20_000 })
          invite = await a.invite((await bob.prepareJoin()).request)
        }
        const before = await b.snapshot()
        const deliveredBefore = delivered
        const token = await signLedgerEntry({
          identity: aliceIdentity,
          entry: { type: 'app.crash', groupID: a.id, subject: identity.id, value: true },
        })
        const initial = crash.writes()
        if (boundary > 0) crash.crashAfter(boundary)
        const remote =
          row.operation === 'remote commit'
            ? a.commitLedger({ tokens: [token] }).catch(() => {})
            : undefined
        await (row.operation === 'remote commit'
          ? vi.waitFor(
              async () => {
                if (boundary > 0 && crash.writes() >= initial + boundary) return
                expect((await b.snapshot()).epoch).toBeGreaterThan(before.epoch)
              },
              { timeout: 20_000 },
            )
          : row.operation === 'dispatch'
            ? b.protocol('app').dispatch('ping')
            : invite == null
              ? b.forget()
              : bob.join(invite)
        ).catch(() => {})
        if (boundary === 0) boundaries = crash.writes() - initial
        const reopened = await world.open()
        const record = await (await reopened.device(reopened.base)).groups.get(a.id)
        const effect = await (await reopened.device(reopened.base)).hubs.getServerDID(
          `${row.operation}-effect`,
        )
        const stored = await (await reopened.store(reopened.base)).get(a.id, {
          includeDeleted: true,
        })
        const queued = await (await reopened.group(reopened.base, a.id)).appOutbox.list()
        const committed =
          row.operation === 'forget'
            ? record?.status === 'forgotten'
            : row.operation === 'remote commit'
              ? stored != null && !stored.deleted && stored.serialized.epoch > before.epoch
              : record?.membership === 1
        if (row.operation !== 'dispatch') expect(effect).toBe(committed ? 'applied' : null)
        expect(stored?.deleted === true).toBe(row.operation === 'forget' && committed)
        await bob.dispose().catch(() => {})
        const restored = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity,
          storage: reopened,
        })
        if (committed && row.operation === 'rejoin')
          expect((await restored.group(a.id)?.snapshot())?.members).toHaveLength(2)
        if (committed && row.operation === 'forget') expect(restored.group(a.id)).toBeUndefined()
        if (row.operation === 'remote commit') {
          await vi.waitFor(
            async () =>
              expect((await restored.group(a.id)?.snapshot())?.epoch).toBe(
                (await a.snapshot()).epoch,
              ),
            { timeout: 20_000 },
          )
        }
        if (row.operation === 'dispatch' && (queued.length > 0 || delivered > deliveredBefore)) {
          await vi.waitFor(() => expect(delivered).toBeGreaterThan(deliveredBefore), {
            timeout: 20_000,
          })
        }
        await restored.dispose()
        await alice.dispose()
        await remote
      }
      expect(boundaries).toBeGreaterThan(0)
    }, 180_000)
  }
}

for (const anchored of [false, true]) {
  test(`offline rejoin drains the active membership before installing and disposal finishes within five seconds, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const aliceIdentity = await deviceIdentity()
    const bobIdentity = await deviceIdentity()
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
    cleanup.push(() => alice.dispose())
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
    await a.protocol('app').dispatch('ping')
    let drains = 0
    const createPeer = rpc.createGroupPeer
    const spy = vi.spyOn(rpc, 'createGroupPeer').mockImplementation((input) => {
      const peer = createPeer(input)
      return {
        ...peer,
        drained: async () => {
          await peer.drained()
          drains++
        },
      }
    })
    cleanup.push(async () => spy.mockRestore())
    const connection = wire.connect(bobIdentity)
    const bob = await createDevice({
      ...common,
      identity: bobIdentity,
      storage: await createMemoryDeviceWorld().open(),
      hubs: { acquire: () => connection.adapter },
      hooks: {
        joined: async (_tx, event) => {
          if (event.cause === 'rejoin') expect(drains).toBeGreaterThan(0)
        },
      },
    })
    cleanup.push(() => bob.dispose())
    const b = await bob.join(
      await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
    )
    const held = b.protocol('app')
    await held.dispatch('ping')
    await connection.goOffline()
    const token = await signLedgerEntry({
      identity: bobIdentity,
      entry: { type: 'app.offline', groupID: a.id, subject: bob.did, value: true },
    })
    const committing = b.commitLedger({ tokens: [token] }).catch(() => {})
    await held.dispatch('ping')
    await a.remove(bob.did)
    expect(b.status).toBe('active')
    const invite = await a.invite((await bob.prepareJoin()).request)
    expect(await bob.join(invite)).toBe(b)
    await committing
    await held.dispatch('ping')
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        bob.dispose(),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('Disposal exceeded five seconds')), 5_000)
        }),
      ])
    } finally {
      clearTimeout(timer)
    }
  }, 90_000)
}

for (const anchored of [false, true]) {
  for (const { stage, droppedTokens, expected } of [
    { stage: 'unaccepted', droppedTokens: [], expected: 2 },
    { stage: 'accepted', droppedTokens: [], expected: 2 },
    { stage: 'installed', droppedTokens: [], expected: 1 },
    { stage: 'installed', droppedTokens: ['dropped'], expected: 2 },
  ]) {
    test(`rejoin retains receipts and settles an ${stage} journal with ${droppedTokens.length} dropped entries, anchored ${anchored}`, async () => {
      const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
      const storage = await createMemoryDeviceWorld().open()
      const common = {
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
      }
      const alice = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity: await deviceIdentity(),
        storage: await createMemoryDeviceWorld().open(),
      })
      cleanup.push(() => alice.dispose())
      let losses = 0
      const bob = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity: await deviceIdentity(),
        storage,
        hooks: {
          commitLost: async () => {
            losses++
          },
        },
      })
      cleanup.push(() => bob.dispose())
      const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
      const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
      await a.remove(bob.did)
      await vi.waitFor(() => expect(b.status).toBe('removed'), { timeout: 20_000 })
      const invite = await a.invite((await bob.prepareJoin()).request)
      await storage.withTransaction(storage.base, async (tx) => {
        const row = await (await storage.store(tx)).get(a.id)
        const records = (await storage.device(tx)).groups
        const record = await records.get(a.id)
        if (row == null || row.deleted || record == null) throw new Error('Missing membership')
        const encode = (dropped: Array<string>) =>
          new TextEncoder().encode(
            JSON.stringify({
              version: 1,
              kind: 'invite',
              candidate: { ...row.serialized, mlsState: toB64U(row.serialized.mlsState) },
              added: ['did:example:absent'],
              removed: [],
              droppedTokens: dropped,
            }),
          )
        const journal = encode([])
        await (await storage.group(tx, a.id)).commitJournal.put({
          publishID: 'interrupted',
          expectedHead: null,
          epoch: row.serialized.epoch,
          commit: new Uint8Array(),
          tokens: [],
          bodies: [],
          kind: 'invite',
          journal: encode(droppedTokens),
        })
        if (stage !== 'unaccepted')
          await (await storage.group(tx, a.id)).commitJournal.markAccepted({
            publishID: 'interrupted',
            sequenceID: '1',
          })
        expect(
          await records.replace({
            ...record,
            installedPublishID: stage === 'installed' ? 'interrupted' : record.installedPublishID,
            receipts: [
              ...record.receipts,
              { publishID: 'older', outcome: 'lost', kind: 'invite', bodies: [], journal },
            ],
          }),
        ).toBe(true)
      })
      expect(await bob.join(invite)).toBe(b)
      await vi.waitFor(
        async () => {
          expect(await (await storage.group(storage.base, a.id)).commitJournal.get()).toBeNull()
          expect((await (await storage.device(storage.base)).groups.get(a.id))?.receipts).toEqual(
            [],
          )
          expect(losses).toBe(expected)
        },
        { timeout: 20_000 },
      )
    }, 90_000)
  }
}

for (const anchored of [false, true]) {
  test(`older invites consume their pending request without replacing a newer membership, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const storage = await createMemoryDeviceWorld().open()
    const signals: Array<AbortSignal> = []
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: ({ signal }: { signal: AbortSignal }) => {
        signals.push(signal)
        return { app: { ping: async () => {} } }
      },
      createHubTransport: () => wire.openTransport(),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    }
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    const bob = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity: await deviceIdentity(),
      storage,
    })
    cleanup.push(
      () => alice.dispose(),
      () => bob.dispose(),
    )
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
    const olderRequest = await bob.prepareJoin()
    const older = await a.invite(olderRequest.request)
    await a.remove(bob.did)
    const newer = await a.invite((await bob.prepareJoin()).request)
    const b = await bob.join(newer)
    await b.protocol('app').dispatch('ping')
    const builds = signals.length
    const activeSignals = signals.filter((signal) => !signal.aborted)
    const before = await b.snapshot()
    expect(await bob.join(older)).toBe(b)
    expect(await b.snapshot()).toEqual(before)
    expect(signals).toHaveLength(builds)
    expect(activeSignals.every((signal) => !signal.aborted)).toBe(true)
    expect(await (await storage.device(storage.base)).joins.cancel(olderRequest.requestID)).toBe(
      false,
    )
    await b.protocol('app').dispatch('ping')
  }, 90_000)
}

for (const downgrade of [false, true]) {
  test(`rejoin rejects ${downgrade ? 'an anchored downgrade' : 'a different anchor'} and restores the active runtime`, async () => {
    const wires = [
      wireFixture(cleanup, { chains: true, authorize: () => true }),
      wireFixture(cleanup, { chains: true, authorize: () => true }),
    ]
    const common = {
      protocols,
      handlers: () => ({ app: { ping: async () => {} } }),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    }
    const make = async (index: number) => {
      const wire = wires[index]
      if (wire == null) throw new Error('Missing hub')
      const device = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity: await deviceIdentity(),
        storage: await createMemoryDeviceWorld().open(),
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        createHubTransport: () => wire.openTransport(),
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const alice = await make(0)
    const bob = await make(0)
    const other = await make(1)
    const a = await alice.createGroup({
      groupID: 'anchor-retained',
      hub: 'https://hub.example/',
      anchored: true,
    })
    const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
    const before = await b.snapshot()
    const alternate = await other.createGroup({
      groupID: a.id,
      hub: 'https://hub.example/',
      anchored: !downgrade,
    })
    const invite = await alternate.invite((await bob.prepareJoin()).request)
    await expect(bob.join(invite)).rejects.toMatchObject({ name: 'AnchorMismatchError' })
    expect(await b.snapshot()).toEqual(before)
    await b.protocol('app').dispatch('ping')
  }, 90_000)
}

test('a removal demotes an admin once and a custom build cannot leave the role', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const open = async () => {
    const identity = await deviceIdentity()
    const device = await createDevice({
      hubs: unpacedHubs(),
      identity,
      storage: await createMemoryDeviceWorld().open(),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    })
    cleanup.push(() => device.dispose())
    return { identity, device }
  }
  const { identity, device: alice } = await open()
  const { device: bob } = await open()
  const { device: carol } = await open()
  const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
  const b = await bob.join(
    await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
  )
  await carol.join(await a.invite((await carol.prepareJoin()).request, { permission: 'admin' }))
  const { epoch } = await a.snapshot()
  await expect(
    a.commit({
      build: async ({ group }) => {
        const leafIndex = group.findMemberLeafIndex(carol.did)
        if (leafIndex == null) throw new Error('Missing member')
        return { kind: 'remove', result: await removeMember({ group, identity, leafIndex }) }
      },
    }),
  ).rejects.toThrow('demotes')
  expect((await a.snapshot()).epoch).toBe(epoch)
  const demotion = await signLedgerEntry({
    identity,
    entry: { type: 'kumiai.role', groupID: a.id, subject: carol.did, value: 'member' },
  })
  const held = (await a.snapshot()).ledger.length
  await a.remove(carol.did, { ledgerEntries: [demotion] })
  expect((await a.snapshot()).ledger).toHaveLength(held + 1)
  await vi.waitFor(async () => expect((await b.snapshot()).members).toHaveLength(2), {
    timeout: 20_000,
  })
  const { device: dave } = await open()
  const d = await dave.join(await a.invite((await dave.prepareJoin()).request))
  const promotion = await signLedgerEntry({
    identity,
    entry: { type: 'kumiai.role', groupID: a.id, subject: bob.did, value: 'admin' },
  })
  await a.remove(bob.did, { ledgerEntries: [promotion] })
  await vi.waitFor(() => expect(b.status).toBe('removed'), { timeout: 20_000 })
  await vi.waitFor(
    async () => expect((await d.snapshot()).epoch).toBe((await a.snapshot()).epoch),
    { timeout: 20_000 },
  )
  expect((await d.snapshot()).members).toHaveLength(2)
}, 60_000)

for (const anchored of [false, true]) {
  for (const stage of ['none', 'unpublished', 'accepted', 'refused'] as const) {
    test(`offline self-removal settles the ${stage} journal after restart, anchored ${anchored}`, async () => {
      const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
      const world = createMemoryDeviceWorld()
      const storage = await world.open()
      const identity = await deviceIdentity()
      const connection = wire.connect(identity)
      let reached = false
      const release = Promise.withResolvers<void>()
      let armed = false
      let acceptedAs: string | undefined
      let refusal: unknown
      let publishID: string | undefined
      const adapter = connection.adapter
      const common = {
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
      }
      const aliceIdentity = await deviceIdentity()
      const alice = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity: aliceIdentity,
        storage: await createMemoryDeviceWorld().open(),
      })
      cleanup.push(() => alice.dispose())
      const publish = adapter.publish.bind(adapter)
      vi.spyOn(adapter, 'publish').mockImplementation(async (params: HubPublishParams) => {
        if (!armed || params.publishID == null) return publish(params)
        armed = false
        publishID = params.publishID
        if (stage === 'refused') {
          const token = await signLedgerEntry({
            identity: aliceIdentity,
            entry: { type: 'app.concurrent', groupID: a.id, subject: alice.did, value: true },
          })
          await a.commitLedger({ tokens: [token] })
        }
        if (stage !== 'unpublished') {
          try {
            acceptedAs = (await publish(params)).sequenceID
          } catch (error) {
            refusal = error
          }
        }
        reached = true
        await release.promise
        throw new Error('Interrupted publication result')
      })
      const bob = await createDevice({
        ...common,
        identity,
        storage,
        hubs: { acquire: () => adapter },
      })
      cleanup.push(() => bob.dispose())
      const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
      const b = await bob.join(
        await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
      )
      const before = await b.snapshot()
      let committing: Promise<unknown> | undefined
      if (stage !== 'none') {
        const token = await signLedgerEntry({
          identity,
          entry: { type: 'app.interrupted', groupID: a.id, subject: bob.did, value: true },
        })
        armed = true
        committing = b.commitLedger({ tokens: [token] }).catch((error: unknown) => error)
        await vi.waitFor(() => expect(publishID).toBeDefined(), { timeout: 20_000 })
        await vi.waitFor(() => expect(reached).toBe(true), { timeout: 20_000 })
        const entry = await (await storage.group(storage.base, a.id)).commitJournal.get()
        expect(entry?.publishID).toBe(publishID)
        expect(entry?.epoch).toBe(before.epoch)
        expect(entry?.acceptedAs).toBeUndefined()
        expect((await b.snapshot()).epoch).toBe(before.epoch)
        if (stage === 'accepted') {
          expect(acceptedAs).toBeDefined()
          await vi.waitFor(async () => expect((await a.snapshot()).epoch).toBe(before.epoch + 1), {
            timeout: 20_000,
          })
        }
        if (stage === 'refused')
          expect(refusal).toMatchObject({
            code: 'KM06',
            data: { reason: 'HEAD_MISMATCH' },
          })
      }
      await connection.goOffline()
      await bob.dispose()
      release.resolve()
      await committing
      await a.remove(identity.id)
      expect(b.status).toBe('active')
      expect(bob.failedGroups()).toEqual([])
      const losses: Array<string> = []
      const changes: Array<boolean> = []
      const left: Array<string> = []
      const restarted = await createDevice({
        hubs: unpacedHubs(),
        ...common,
        identity,
        storage: await world.open(),
        hooks: {
          commitLost: async (_tx, notice) => {
            losses.push(notice.publishID)
          },
        },
      })
      cleanup.push(() => restarted.dispose())
      restarted.events.on('stateChanged', (change) => {
        changes.push(change.selfRemoved)
      })
      restarted.events.on('groupLeft', (event) => {
        left.push(event.groupID)
      })
      const restored = restarted.group(a.id)
      expect(restored).toBeDefined()
      await vi.waitFor(
        () => {
          expect(restarted.failedGroups()).toEqual([])
          expect(restored?.status).toBe('removed')
          expect(changes).toContain(true)
          expect(left).toEqual([a.id])
          expect(losses).toEqual(stage === 'unpublished' || stage === 'refused' ? [publishID] : [])
        },
        { timeout: 20_000 },
      )
      expect(await (await storage.group(storage.base, a.id)).commitJournal.get()).toBeNull()
      const record = await (await storage.device(storage.base)).groups.get(a.id)
      expect(record?.status).toBe('removed')
      expect(record?.receipts).toEqual([])
      if (stage === 'accepted') expect(record?.installedPublishID).toBe(publishID)
      await restored?.forget()
      expect(restarted.group(a.id)).toBeUndefined()
      expect(restarted.failedGroups()).toEqual([])
    }, 90_000)
  }
}
