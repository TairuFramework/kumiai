import { normalizeDID } from '@kokuin/token'
import { createDevice } from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { GroupHandle } from '@kumiai/mls'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  encodeGroupAnchor,
  processWelcome,
  signLedgerEntry,
} from '@kumiai/mls'
import { createHubAnchoredGroup, GroupHandleRegistry } from '@kumiai/mls-rpc'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const hubURL = 'https://hub.example/'
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = { app: { ping: { type: 'event' as const, retain: 'log' as const } } }
const handlers = () => ({ app: { ping: async () => {} } })

async function setup(anchored: boolean) {
  const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
  const identity = await deviceIdentity()
  const otherIdentity = await deviceIdentity()
  const world = createMemoryDeviceWorld()
  const storage = await world.open()
  const otherStorage = await createMemoryDeviceWorld().open()
  const groupID = `commits-${crypto.randomUUID()}`
  const bundle = await createKeyPackageBundle({ identity: otherIdentity, now: Date.now })
  let other: GroupHandle | undefined
  const addMember = async (group: GroupHandle) => {
    const { invite } = await createInvite({
      group,
      identity,
      recipientDID: otherIdentity.id,
      permission: 'member',
    })
    const result = await commitInvite({
      group,
      identity,
      invite,
      keyPackage: bundle.publicPackage,
      now: Date.now,
    })
    other = (
      await processWelcome({
        identity: otherIdentity,
        invite,
        welcome: result.welcomeMessage,
        keyPackageBundle: bundle,
      })
    ).group
    return result.newGroup
  }
  const group = anchored
    ? (
        await createHubAnchoredGroup({
          identity,
          groupID,
          now: Date.now,
          controllerSigner: {
            controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
            signController: async () => null,
          },
          registrationStore: (await storage.group(storage.base, groupID)).registration,
          prepare: async (created) => ({ ...created, group: await addMember(created.group) }),
          persist: async () => {},
        })
      ).group
    : await addMember((await createGroup({ identity, groupID, now: Date.now })).group)
  if (other == null) throw new Error('Missing second member')
  const runtime = createRuntime({
    fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
  })
  for (const [port, handle] of [
    [storage, group],
    [otherStorage, other],
  ] as const) {
    await (await port.device(port.base)).groups.insert({
      groupID,
      revision: 0,
      status: 'active',
      membership: 0,
      anchored,
      anchor: encodeGroupAnchor(group.anchor),
      hubStoreID: anchored ? await wire.store.storeID() : null,
      designatedHubURL: hubURL,
      source: null,
      hubChange: null,
      installedPublishID: null,
      receipts: [],
    })
    const registry = new GroupHandleRegistry({ scopes: port, runtime })
    await registry.seed({ groupID, handle, scope: port.base })
    await registry.dispose()
  }
  const common = { runtime, protocols, handlers, createHubTransport: () => wire.openTransport() }
  return { world, storage, otherStorage, groupID, identity, otherIdentity, common }
}

for (const anchored of [false, true]) {
  test(`two real members commit ledger entries and remove a member, anchored ${anchored}`, async () => {
    const f = await setup(anchored)
    const alice = await createDevice({ ...f.common, identity: f.identity, storage: f.storage })
    cleanup.push(() => alice.dispose())
    const bob = await createDevice({
      ...f.common,
      identity: f.otherIdentity,
      storage: f.otherStorage,
    })
    cleanup.push(() => bob.dispose())
    const a = alice.group(f.groupID)
    const b = bob.group(f.groupID)
    if (a == null || b == null) throw new Error('Missing group')
    await Promise.all([a.protocol('app').dispatch('ping'), b.protocol('app').dispatch('ping')])
    const token = await signLedgerEntry({
      identity: f.identity,
      entry: { type: 'app.value', groupID: f.groupID, subject: f.identity.id, value: 'value' },
    })
    await expect(b.commitLedger({ tokens: [token] })).rejects.toThrow('admin')
    expect(
      await (await f.otherStorage.group(f.otherStorage.base, f.groupID)).commitJournal.get(),
    ).toBeNull()
    await a.commitLedger({ tokens: [token] })
    await vi.waitFor(
      async () => expect((await b.snapshot()).epoch).toBe((await a.snapshot()).epoch),
      { timeout: 20_000 },
    )
    await a.remove(f.otherIdentity.id)
    await vi.waitFor(
      async () =>
        expect((await b.snapshot()).members.map((member) => normalizeDID(member.id))).toEqual(
          (await a.snapshot()).members.map((member) => normalizeDID(member.id)),
        ),
      { timeout: 20_000 },
    )
    expect((await a.snapshot()).members).toHaveLength(1)
    expect(
      (await (await f.otherStorage.device(f.otherStorage.base)).groups.get(f.groupID))?.status,
    ).toBe('removed')
  }, 60_000)

  for (const removal of [false, true]) {
    test(`crashes after every write of ${removal ? 'removal' : 'ledger commit'}, anchored ${anchored}`, async () => {
      let boundaries = 0
      for (let boundary = 0; boundary <= boundaries; boundary++) {
        const f = await setup(anchored)
        const crash = createCrashingStorage(f.storage)
        const hooks = {
          stateChanged: async (tx: MemoryScope, change: { cause: string }) => {
            if (change.cause === 'ownCommit') {
              const hubs = (await f.storage.device(tx)).hubs
              const prior = await hubs.getServerDID('effect')
              await hubs.setServerDID({
                hubURL: 'effect',
                expected: prior,
                serverDID: String(Number(prior ?? '0') + 1),
              })
            }
          },
        }
        const alice = await createDevice({
          ...f.common,
          identity: f.identity,
          storage: crash.storage,
          hooks,
        })
        const a = alice.group(f.groupID)
        if (a == null) throw new Error('Missing group')
        await a.protocol('app').dispatch('ping')
        const before = await a.snapshot()
        const initial = crash.writes()
        if (boundary > 0) crash.crashAfter(boundary)
        const token = await signLedgerEntry({
          identity: f.identity,
          entry: { type: 'app.value', groupID: f.groupID, subject: f.identity.id, value: 'value' },
        })
        await (removal ? a.remove(f.otherIdentity.id) : a.commitLedger({ tokens: [token] })).catch(
          () => {},
        )
        if (boundary === 0) boundaries = crash.writes() - initial
        const reopened = await f.world.open()
        const row = await (await reopened.store(reopened.base)).get(f.groupID)
        const record = await (await reopened.device(reopened.base)).groups.get(f.groupID)
        const effect = await (await reopened.device(reopened.base)).hubs.getServerDID('effect')
        const journal = await (await reopened.group(reopened.base, f.groupID)).commitJournal.get()
        if (row == null || row.deleted || record == null) throw new Error('Missing state')
        const installed = row.serialized.epoch > before.epoch
        expect(effect).toBe(installed ? '1' : null)
        expect(record.installedPublishID != null).toBe(installed)
        expect(record.receipts).toEqual([])
        if (journal != null && installed) expect(journal.publishID).toBe(record.installedPublishID)
        await alice.dispose().catch(() => {})
        const restored = await createDevice({
          ...f.common,
          identity: f.identity,
          storage: reopened,
          hooks,
        })
        const bob = await createDevice({
          ...f.common,
          identity: f.otherIdentity,
          storage: f.otherStorage,
        })
        try {
          const restoredGroup = restored.group(f.groupID)
          const bobGroup = bob.group(f.groupID)
          if (restoredGroup == null || bobGroup == null) throw new Error('Missing restored group')
          await restoredGroup.protocol('app').dispatch('ping')
          await vi.waitFor(
            async () =>
              expect(
                (await restoredGroup.snapshot()).members.map((member) => normalizeDID(member.id)),
              ).toEqual(
                (await bobGroup.snapshot()).members.map((member) => normalizeDID(member.id)),
              ),
            { timeout: 20_000 },
          )
          if (removal && (await restoredGroup.snapshot()).members.length === 1) {
            await vi.waitFor(
              async () =>
                expect(
                  (await (await f.otherStorage.device(f.otherStorage.base)).groups.get(f.groupID))
                    ?.status,
                ).toBe('removed'),
              { timeout: 20_000 },
            )
          } else {
            await vi.waitFor(
              async () =>
                expect((await restoredGroup.snapshot()).epoch).toBe(
                  (await bobGroup.snapshot()).epoch,
                ),
              { timeout: 20_000 },
            )
          }
          expect(await (await reopened.device(reopened.base)).hubs.getServerDID('effect')).toBe(
            (await restoredGroup.snapshot()).epoch > before.epoch ? '1' : null,
          )
          expect(
            (await (await reopened.group(reopened.base, f.groupID)).commitJournal.get()) == null,
            `journal at boundary ${boundary}`,
          ).toBe(true)
          expect(
            (await (await reopened.device(reopened.base)).groups.get(f.groupID))?.receipts,
          ).toEqual([])
        } finally {
          await restored.dispose()
          await bob.dispose()
        }
      }
      expect(boundaries).toBeGreaterThan(0)
    }, 180_000)
  }
}
