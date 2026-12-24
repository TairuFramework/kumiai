import { createDevice, type DeviceStorage } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { encodeOwedIntent } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const StorageErrors = defineErrors('ST', { CONNECTION_DOWN: 'unavailable' })
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type Release = 'works' | 'fails once' | 'fails until the restart'

function failReleases(storage: DeviceStorage<MemoryScope>) {
  const faults = { active: 0, seen: 0 }
  const failing: DeviceStorage<MemoryScope> = {
    ...storage,
    group: async (scope, groupID) => {
      const ports = await storage.group(scope, groupID)
      return {
        ...ports,
        recoveryJournal: {
          ...ports.recoveryJournal,
          clearIntent: async () => {
            if (faults.active > 0) {
              faults.active--
              faults.seen++
              throw StorageErrors.create('CONNECTION_DOWN')
            }
            await ports.recoveryJournal.clearIntent()
          },
        },
      }
    },
  }
  return { failing, faults }
}

test.each<{ change: string; promote: boolean; release: Release }>([
  { change: 'nothing changed', promote: false, release: 'works' },
  { change: 'the member became an admin', promote: true, release: 'works' },
  { change: 'nothing changed', promote: false, release: 'fails once' },
  { change: 'the member became an admin', promote: true, release: 'fails once' },
  { change: 'nothing changed', promote: false, release: 'fails until the restart' },
])(
  'an owed entry is reported as lost once when its release $release and $change before a restart',
  async ({ promote, release }) => {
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
    const settle = async (deviceStorage: DeviceStorage<MemoryScope>) => {
      const bob = await open('bob', deviceStorage)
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
    const { failing, faults } = failReleases(storage)
    if (release === 'fails until the restart') {
      faults.active = Number.POSITIVE_INFINITY
      const bob = await open('bob', failing)
      await vi.waitFor(() => expect(faults.seen).toBeGreaterThan(1), { timeout: 20_000 })
      expect(commitLost).not.toHaveBeenCalled()
      await bob.dispose()
    } else {
      if (release === 'fails once') faults.active = 1
      const { bob } = await settle(failing)
      expect(faults.seen).toBe(release === 'fails once' ? 1 : 0)
      expect(commitLost).toHaveBeenCalledTimes(1)
      await bob.dispose()
    }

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
    const restarted = await settle(storage)
    expect((await restarted.b.snapshot()).ledger.map((entry) => entry.token)).not.toContain(owed)
    expect(commitLost).toHaveBeenCalledTimes(1)
    expect(await ports.recoveryJournal.getIntent()).toBeNull()
  },
  60_000,
)
