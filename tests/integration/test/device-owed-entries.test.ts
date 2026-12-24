import { createDevice, type DeviceStorage } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { encodeOwedIntent } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test.fails.each([
  { change: 'nothing changed', promote: false },
  { change: 'the member became an admin', promote: true },
])(
  'an owed entry reported as lost stays lost after a restart when $change',
  async ({ promote }) => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const identities = { alice: await deviceIdentity(), bob: await deviceIdentity() }
    const storage = await createMemoryDeviceWorld().open()
    const commitLost = vi.fn(async () => {})
    const open = async (
      name: keyof typeof identities,
      deviceStorage: DeviceStorage<MemoryScope>,
    ) => {
      const device = await createDevice({
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        protocols: {},
        handlers: () => ({}),
        createHubTransport: () => wire.openTransport(),
        identity: identities[name],
        storage: deviceStorage,
        hooks: name === 'bob' ? { commitLost } : undefined,
      })
      cleanup.push(() => device.dispose())
      return device
    }
    const alice = await open('alice', await createMemoryDeviceWorld().open())
    const first = await open('bob', storage)
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    const joined = await first.join(await a.invite((await first.prepareJoin()).request))
    await vi.waitFor(() => expect(joined.health().activation).toBe('active'), { timeout: 20_000 })
    await first.dispose()

    const owed = await signLedgerEntry({
      identity: identities.bob,
      entry: { type: 'app.owed', groupID: a.id, subject: identities.bob.id, value: true },
    })
    const ports = await storage.group(storage.base, a.id)
    await ports.recoveryJournal.putIntent(
      encodeOwedIntent({ owed: [owed], awaitingBootstrap: null }),
    )
    const settle = async () => {
      const bob = await open('bob', storage)
      const b = bob.group(a.id)
      if (b == null) throw new Error('Missing group')
      await vi.waitFor(
        async () => {
          expect(b.health()).toMatchObject({ activation: 'active', blocked: null, running: true })
          expect((await b.snapshot()).epoch).toBe((await a.snapshot()).epoch)
          const record = await (await storage.device(storage.base)).groups.get(a.id)
          expect(record?.receipts).toEqual([])
        },
        { timeout: 20_000 },
      )
      return { bob, b }
    }
    const reported = await settle()
    expect(commitLost).toHaveBeenCalledTimes(1)
    await reported.bob.dispose()

    if (promote)
      await a.commitLedger({
        tokens: [
          await signLedgerEntry({
            identity: identities.alice,
            entry: {
              type: 'kumiai.role',
              groupID: a.id,
              subject: identities.bob.id,
              value: 'admin',
            },
          }),
        ],
      })
    const restarted = await settle()
    expect((await restarted.b.snapshot()).ledger.map((entry) => entry.token)).not.toContain(owed)
    expect(commitLost).toHaveBeenCalledTimes(1)
  },
  60_000,
)
