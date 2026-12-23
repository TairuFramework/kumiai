import { RequestError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { type CreateDeviceParams, createDevice } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { getErrorDetails } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'
import { createFaultyStorage, type StorageFault } from './fixtures/faulty-storage.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test.each<StorageFault>(['not sent', 'not applied', 'applied'])(
  'a commit settles once when one of its storage writes is %s',
  async (fault) => {
    const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
    const common = {
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols: {},
      handlers: () => ({}),
      createHubTransport: () => wire.openTransport(),
    }
    const identity = await deviceIdentity()
    const { storage, failWrite, failed } = createFaultyStorage(
      await createMemoryDeviceWorld().open(),
    )
    const lost = vi.fn(async () => {})
    const alice = await createDevice({
      ...common,
      identity,
      storage,
      hooks: { commitLost: lost },
    })
    cleanup.push(() => alice.dispose())
    const bob = await createDevice({
      ...common,
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
    })
    cleanup.push(() => bob.dispose())
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
    const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
    const commit = async (value: number) =>
      a.commitLedger({
        tokens: [
          await signLedgerEntry({
            identity,
            entry: { type: 'app.value', groupID: a.id, subject: normalizeDID(identity.id), value },
          }),
        ],
      })
    await commit(0)

    let position = 0
    do {
      position++
      process.stderr.write(' \n')
      const { epoch } = await a.snapshot()
      failWrite(position, fault)
      const outcome = await commit(position).then(
        () => 'installed',
        () => 'rejected',
      )
      await vi.waitFor(
        async () => {
          const ports = await storage.group(storage.base, a.id)
          expect(await ports.commitJournal.get(), `journal at ${position}`).toBeNull()
          expect(a.health(), `health at ${position}`).toMatchObject({
            blocked: null,
            running: true,
          })
        },
        { timeout: 10_000 },
      )
      const reached = failed()
      failWrite(0, fault)
      const after = (await a.snapshot()).epoch
      expect([epoch, epoch + 1], `epoch at ${position}`).toContain(after)
      if (outcome === 'installed') expect(after).toBe(epoch + 1)
      const row = await (await storage.store(storage.base)).get(a.id)
      expect(row?.deleted === false && row.serialized.epoch, `durable at ${position}`).toBe(after)
      await commit(-position)
      expect((await a.snapshot()).epoch, `next epoch at ${position}`).toBe(after + 1)
      await vi.waitFor(
        async () => expect((await b.snapshot()).epoch, `peer at ${position}`).toBe(after + 1),
        { timeout: 10_000 },
      )
      expect(alice.failedGroups()).toEqual([])
      if (!reached) break
    } while (position < 60)
    expect(position).toBeGreaterThan(5)
    expect(position).toBeLessThan(60)
    expect(lost).not.toHaveBeenCalled()
  },
  120_000,
)

const WRITES_OF_THE_REJECTED_COMMAND = 1

for (const outcome of ['installed', 'lost', 'rebuilt'] as const) {
  const applied: StorageFault = outcome === 'lost' ? 'applied' : 'applied without a commit callback'
  test.each<StorageFault>(['not sent', applied])(
    `a commit that is ${outcome} settles once when a settlement write is %s`,
    async (fault) => {
      let stopped = 0
      let reached = true
      for (let position = 1; reached; position++) {
        const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
        const identity = await deviceIdentity()
        const { adapter } = wire.connect(identity)
        const common = {
          runtime: createRuntime({
            fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
          }),
          protocols: {},
          handlers: () => ({}),
          createHubTransport: () => wire.openTransport(),
        }
        const base = await createMemoryDeviceWorld().open()
        const { storage, failWrite, failed } = createFaultyStorage(base)
        const count = async (tx: MemoryScope) => {
          const { hubs } = await base.device(tx)
          const prior = await hubs.getServerDID('effect')
          await hubs.setServerDID({
            hubURL: 'effect',
            expected: prior,
            serverDID: String(Number(prior ?? '0') + 1),
          })
        }
        let counting = false
        const params: CreateDeviceParams<MemoryScope, Record<string, never>> = {
          ...common,
          identity,
          storage,
          hubs: { acquire: () => adapter },
          hooks: {
            commitLost: count,
            stateChanged: async (tx, change) => {
              if (counting && change.cause === 'ownCommit') await count(tx)
            },
          },
        }
        const alice = await createDevice(params)
        const bobIdentity = await deviceIdentity()
        const bob = await createDevice({
          ...common,
          identity: bobIdentity,
          storage: await createMemoryDeviceWorld().open(),
        })
        const carol = await createDevice({
          ...common,
          identity: await deviceIdentity(),
          storage: await createMemoryDeviceWorld().open(),
        })
        const a = await alice.createGroup({ hub: 'https://hub.example/', anchored: false })
        const b = await bob.join(
          await a.invite((await bob.prepareJoin()).request, { permission: 'admin' }),
        )
        await carol.join(await a.invite((await carol.prepareJoin()).request))
        await vi.waitFor(async () => expect((await b.snapshot()).members).toHaveLength(3), {
          timeout: 20_000,
        })
        const publish = adapter.publish.bind(adapter)
        let armed = true
        vi.spyOn(adapter, 'publish').mockImplementation(async (message: HubPublishParams) => {
          if (!armed || message.publishID == null) return publish(message)
          armed = false
          if (outcome === 'installed') await publish(message)
          else {
            const entry = { type: 'app.value', groupID: a.id, subject: bob.did, value: 1 }
            await b.commitLedger({
              tokens: [await signLedgerEntry({ identity: bobIdentity, entry })],
            })
          }
          failWrite(WRITES_OF_THE_REJECTED_COMMAND + position, fault)
          throw new RequestError(EnkakuErrors.params('HANDLER_FAILED'))
        })
        counting = true
        const entry = { type: 'app.value', groupID: a.id, subject: alice.did, value: true }
        const command =
          outcome === 'lost'
            ? a.remove(carol.did)
            : a.commitLedger({ tokens: [await signLedgerEntry({ identity, entry })] })
        await command.catch(() => {})
        const settled = async () => {
          const record = await (await base.device(base.base)).groups.get(a.id)
          expect(record?.receipts.length, `receipts at ${position}`).toBe(0)
          expect(
            await (await base.group(base.base, a.id)).commitJournal.get(),
            `journal at ${position}`,
          ).toBeNull()
        }
        await vi.waitFor(
          async () => {
            if (alice.failedGroups().length === 0) await settled()
          },
          { timeout: 20_000 },
        )
        reached = failed()
        failWrite(0, fault)
        let current = a
        let device = alice
        const [failure] = alice.failedGroups()
        if (failure != null) {
          stopped++
          expect(getErrorDetails(failure.error)?.reason).toBe('SETTLEMENT_WRITE_INTERRUPTED')
          await alice.dispose()
          device = await createDevice({
            ...params,
            storage: base,
            hubs: { acquire: () => wire.connect(identity).adapter },
          })
          await vi.waitFor(settled, { timeout: 20_000 })
          const reopened = device.group(a.id)
          if (reopened == null) throw new Error('Missing group')
          current = reopened
        }
        const row = await (await base.store(base.base)).get(a.id)
        expect(row?.deleted === false && row.serialized.epoch, `epoch at ${position}`).toBe(
          (await current.snapshot()).epoch,
        )
        expect(
          await (await base.device(base.base)).hubs.getServerDID('effect'),
          `effects at ${position}`,
        ).toBe('1')
        await Promise.all([device.dispose(), bob.dispose(), carol.dispose()])
      }
      expect(stopped > 0).toBe(fault === 'applied without a commit callback')
    },
    180_000,
  )
}
