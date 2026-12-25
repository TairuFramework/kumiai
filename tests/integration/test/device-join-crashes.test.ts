import { nobleCrypto } from '@kokuin/crypto'
import { createDevice } from '@kumiai/device'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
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

for (const anchored of [false, true]) {
  for (const operation of ['invite', 'join'] as const) {
    test(`crash after every durable write of ${operation}, anchored ${anchored}`, async () => {
      let boundaries = 0
      for (let boundary = 0; boundary <= boundaries; boundary++) {
        const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
        const aliceIdentity = await deviceIdentity()
        const bobIdentity = await deviceIdentity()
        const world = createMemoryDeviceWorld()
        const storage = await world.open()
        const crash = createCrashingStorage(storage)
        const otherStorage = await createMemoryDeviceWorld().open()
        let encoded: Uint8Array | undefined
        const effect = async (tx: MemoryScope) => {
          const hubs = (await storage.device(tx)).hubs
          const prior = await hubs.getServerDID('effect')
          expect(
            await hubs.setServerDID({
              hubURL: 'effect',
              expected: prior,
              serverDID: String(Number(prior ?? '0') + 1),
            }),
          ).toBe(true)
        }
        const common = {
          runtime: createRuntime({
            fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
          }),
          protocols: { app: { ping: { type: 'event' as const, retain: 'log' as const } } },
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
          storage: operation === 'invite' ? crash.storage : otherStorage,
          hooks:
            operation === 'invite'
              ? {
                  admitCommit: async (_tx, notice) => {
                    if (notice.kind === 'invite') encoded = notice.invite
                  },
                  stateChanged: async (tx, change) => {
                    if (change.added.length > 0) await effect(tx)
                  },
                }
              : undefined,
        })
        const bob = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity: bobIdentity,
          storage: operation === 'join' ? crash.storage : otherStorage,
          hooks: operation === 'join' ? { joined: async (tx) => effect(tx) } : undefined,
        })
        const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
        const token = await signLedgerEntry({
          identity: aliceIdentity,
          entry: { type: 'app.ready', groupID: a.id, subject: aliceIdentity.id, value: true },
        })
        await a.commitLedger({ tokens: [token] })
        const pending = await bob.prepareJoin()
        if (operation === 'join') encoded = await a.invite(pending.request)
        const initial = crash.writes()
        if (boundary > 0) crash.crashAfter(boundary)
        await (operation === 'invite'
          ? a.invite(pending.request)
          : encoded == null
            ? Promise.reject(new Error('Missing invite'))
            : bob.join(encoded)
        ).catch(() => {})
        if (boundary === 0) boundaries = crash.writes() - initial
        const reopened = await world.open()
        const record = await (await reopened.device(reopened.base)).groups.get(a.id)
        const row = await (await reopened.store(reopened.base)).get(a.id)
        const marker = await (await reopened.device(reopened.base)).hubs.getServerDID('effect')
        const installed =
          operation === 'join'
            ? record != null
            : row != null && !row.deleted && row.serialized.epoch > 1
        expect(marker).toBe(installed ? '1' : null)
        if (operation === 'join') {
          const state = await (await reopened.device(reopened.base)).joins.find(
            toB64U(await nobleCrypto.blake3({ input: pending.request, dkLen: 32 })),
          )
          expect(state?.status).toBe(installed ? 'consumed' : 'pending')
          expect(record?.membership ?? 0).toBe(0)
        }
        await (operation === 'invite' ? alice.dispose() : bob.dispose()).catch(() => {})
        const restored = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity: operation === 'invite' ? aliceIdentity : bobIdentity,
          storage: reopened,
          hooks:
            operation === 'join'
              ? { joined: async (tx) => effect(tx) }
              : {
                  stateChanged: async (tx, change) => {
                    if (change.added.length > 0) await effect(tx)
                  },
                },
        })
        try {
          if (encoded == null && operation === 'invite') {
            const group = restored.group(a.id)
            if (group == null) throw new Error('Missing restored group')
            encoded = await group.invite(pending.request)
          }
          if (encoded == null) throw new Error('Missing invite')
          if (operation === 'invite') {
            await vi.waitFor(
              async () => {
                expect(
                  await (await reopened.group(reopened.base, a.id)).commitJournal.get(),
                ).toBeNull()
                expect(
                  (await (await reopened.device(reopened.base)).groups.get(a.id))?.receipts,
                ).toEqual([])
              },
              { timeout: 20_000 },
            )
            await bob.join(encoded)
          } else await restored.join(encoded)
          expect(await (await reopened.device(reopened.base)).hubs.getServerDID('effect')).toBe('1')
        } finally {
          await restored.dispose()
          await (operation === 'invite' ? bob.dispose() : alice.dispose())
        }
      }
      expect(boundaries).toBeGreaterThan(0)
    }, 180_000)
  }
}
