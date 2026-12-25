import { RequestError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import { type CreateDeviceParams, createDevice } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { signLedgerEntry } from '@kumiai/mls'
import type { MemoryScope } from '@kumiai/mls-rpc-testing'
import { hasCategory } from '@sozai/error'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'
import { createFaultyStorage, type StorageFault } from './fixtures/faulty-storage.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type FaultCase = { operation: 'read' | 'write'; fault: StorageFault }

test.each<FaultCase>([
  { operation: 'read', fault: 'not sent' },
  { operation: 'write', fault: 'not sent' },
  { operation: 'write', fault: 'not applied' },
  { operation: 'write', fault: 'applied' },
  { operation: 'write', fault: 'applied without a commit callback' },
])(
  'a commit settles once when one storage $operation of it is $fault',
  async ({ operation, fault }) => {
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
    const base = await createMemoryDeviceWorld().open()
    const faulty = createFaultyStorage(base)
    const { storage, failed } = faulty
    const failAt = (position: number) =>
      operation === 'read' ? faulty.failRead(position) : faulty.failWrite(position, fault)
    const lost = vi.fn(async () => {})
    const alice = await createDevice({
      hubs: unpacedHubs(),
      ...common,
      identity,
      storage,
      hooks: { commitLost: lost },
    })
    cleanup.push(() => alice.dispose())
    const bob = await createDevice({
      hubs: unpacedHubs(),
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
      const { epoch } = await a.snapshot()
      failAt(position)
      const outcome = await commit(position).then(
        () => 'installed',
        () => 'rejected',
      )
      await vi.waitFor(
        async () => {
          const ports = await base.group(base.base, a.id)
          expect(await ports.commitJournal.get(), `journal at ${position}`).toBeNull()
          expect(a.health(), `health at ${position}`).toMatchObject({
            blocked: null,
            running: true,
          })
        },
        { timeout: 10_000 },
      )
      const reached = failed()
      failAt(0)
      const after = (await a.snapshot()).epoch
      expect([epoch, epoch + 1], `epoch at ${position}`).toContain(after)
      if (outcome === 'installed') expect(after).toBe(epoch + 1)
      const row = await (await base.store(base.base)).get(a.id)
      expect(row?.deleted === false && row.serialized.epoch, `durable at ${position}`).toBe(after)
      await commit(-position)
      expect((await a.snapshot()).epoch, `next epoch at ${position}`).toBe(after + 1)
      await vi.waitFor(
        async () => expect((await b.snapshot()).epoch, `peer at ${position}`).toBe(after + 1),
        { timeout: 10_000 },
      )
      expect(alice.failedGroups()).toEqual([])
      if (!reached) break
    } while (position < 300)
    expect(position).toBeGreaterThan(5)
    expect(position).toBeLessThan(300)
    expect(lost).not.toHaveBeenCalled()
  },
  120_000,
)

const WRITES_OF_THE_REJECTED_COMMAND = 1

for (const outcome of ['installed', 'lost', 'rebuilt'] as const) {
  test.each<FaultCase>([
    { operation: 'read', fault: 'not sent' },
    { operation: 'write', fault: 'not sent' },
    { operation: 'write', fault: 'applied without a commit callback' },
  ])(
    `a commit that is ${outcome} settles once when a settlement $operation is $fault`,
    async ({ operation, fault }) => {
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
        const faulty = createFaultyStorage(base)
        const { storage, failed } = faulty
        const failAt = (position: number) =>
          operation === 'read' ? faulty.failRead(position) : faulty.failWrite(position, fault)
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
          hubs: unpacedHubs(),
          ...common,
          identity: bobIdentity,
          storage: await createMemoryDeviceWorld().open(),
        })
        const carol = await createDevice({
          hubs: unpacedHubs(),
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
          failAt(operation === 'read' ? position : WRITES_OF_THE_REJECTED_COMMAND + position)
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
        await vi.waitFor(settled, { timeout: 20_000 })
        reached = failed()
        failAt(0)
        expect(alice.failedGroups()).toEqual([])
        const row = await (await base.store(base.base)).get(a.id)
        expect(row?.deleted === false && row.serialized.epoch, `epoch at ${position}`).toBe(
          (await a.snapshot()).epoch,
        )
        expect(
          await (await base.device(base.base)).hubs.getServerDID('effect'),
          `effects at ${position}`,
        ).toBe('1')
        await Promise.all([alice.dispose(), bob.dispose(), carol.dispose()])
      }
    },
    180_000,
  )
}

const HUB_URLS = ['https://hub.example/', 'https://next.example/'] as const

for (const role of ['admin', 'member'] as const) {
  test.each<FaultCase>([
    { operation: 'read', fault: 'not sent' },
    { operation: 'write', fault: 'not sent' },
    { operation: 'write', fault: 'not applied' },
    { operation: 'write', fault: 'applied' },
    { operation: 'write', fault: 'applied without a commit callback' },
  ])(
    `a hub move ends once on every device when a storage $operation of the ${role} is $fault`,
    async ({ operation, fault }) => {
      const wires = HUB_URLS.map((url) => ({
        url,
        wire: wireFixture(cleanup, { chains: false, authorize: () => true }),
      }))
      const wireOf = (address: string) => {
        const found = wires.find(({ url }) => address.startsWith(url))
        if (found == null) throw new Error(`Unknown hub ${address}`)
        return found.wire
      }
      const common = {
        runtime: createRuntime({
          fetch: async (input) =>
            Response.json({
              did: wireOf(input instanceof Request ? input.url : String(input)).identity.id,
              protocols: {},
            }),
        }),
        protocols: {},
        handlers: () => ({}),
        createHubTransport: ({ dialURL }: { dialURL: string }) => wireOf(dialURL).openTransport(),
      }
      const base = await createMemoryDeviceWorld().open()
      const faulty = createFaultyStorage(base)
      const { storage, failed } = faulty
      const failAt = (position: number) =>
        operation === 'read' ? faulty.failRead(position) : faulty.failWrite(position, fault)
      const healthy = await createMemoryDeviceWorld().open()
      const moves = { alice: [] as Array<string>, bob: [] as Array<string> }
      const openDevice = async (name: 'alice' | 'bob', identity: MultiKeyIdentity) => {
        const device = await createDevice({
          hubs: unpacedHubs(),
          ...common,
          identity,
          storage: (name === 'alice') === (role === 'admin') ? storage : healthy,
        })
        cleanup.push(() => device.dispose())
        device.events.on('hubChanged', ({ hubURL }) => moves[name].push(hubURL))
        return device
      }
      const identities = { alice: await deviceIdentity(), bob: await deviceIdentity() }
      const alice = await openDevice('alice', identities.alice)
      const bob = await openDevice('bob', identities.bob)
      const a = await alice.createGroup({ hub: HUB_URLS[0], anchored: false })
      const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
      const faultyDevice = role === 'admin' ? alice : bob
      const failedOrMoved = (target: string) =>
        vi.waitFor(
          async () => {
            if (failed()) return
            const record = await (await base.device(base.base)).groups.get(a.id)
            expect(record).toMatchObject({ designatedHubURL: target, hubChange: null })
            expect((role === 'admin' ? a : b).health()).toMatchObject({
              activation: 'active',
              move: null,
              running: true,
            })
          },
          { timeout: 20_000 },
        )
      const settled = (position: number) =>
        vi.waitFor(
          async () => {
            if (operation === 'read' && faultyDevice.failedGroups().length > 0)
              await faultyDevice.retryHubs()
            const epochs = await Promise.all(
              [a, b].map(async (group) => (await group.snapshot()).epoch),
            )
            expect(epochs[0], `epochs at ${position}`).toBe(epochs[1])
            for (const { base: scope, group } of [base, healthy])
              expect(
                await (await group(scope, a.id)).commitJournal.get(),
                `journal at ${position}`,
              ).toBeNull()
            expect(a.hubURL, `hubs at ${position}`).toBe(b.hubURL)
            for (const group of [a, b])
              expect(group.health(), `health at ${position}`).toMatchObject({
                activation: 'active',
                blocked: null,
                move: null,
                running: true,
              })
          },
          { timeout: 20_000 },
        )
      await settled(0)

      const expected: Array<string> = []
      let position = 0
      let reached = true
      while (reached && position < 300) {
        position++
        const from = a.hubURL
        const target = from === HUB_URLS[0] ? HUB_URLS[1] : HUB_URLS[0]
        failAt(position)
        const outcome: unknown = await a.setHub({ hub: target }).then(
          () => 'moved',
          (error: unknown) => error,
        )
        if (operation === 'read') await failedOrMoved(target)
        else await settled(position)
        reached = failed()
        failAt(0)
        if (operation === 'read' && reached) await settled(position)
        if (outcome === 'moved') expect(a.hubURL).toBe(target)
        if (hasCategory(outcome, 'unavailable'))
          expect(a.hubURL, `refused at ${position}`).toBe(from)
        await a.setHub({ hub: target })
        await settled(position)
        expect(a.hubURL, `hub at ${position}`).toBe(target)
        const record = await (await storage.device(storage.base)).groups.get(a.id)
        expect(record, `record at ${position}`).toMatchObject({
          designatedHubURL: target,
          hubChange: null,
          source: { hubURL: target },
          receipts: [],
        })
        expected.push(target)
        expect(moves, `events at ${position}`).toEqual({ alice: expected, bob: expected })
      }
      expect(position).toBeGreaterThan(5)
      expect(reached).toBe(false)
      expect([...alice.failedGroups(), ...bob.failedGroups()]).toEqual([])
    },
    300_000,
  )
}
