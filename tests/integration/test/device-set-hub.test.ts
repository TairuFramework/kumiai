import { createDevice, type Device, type DeviceProtocols } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { signLedgerEntry } from '@kumiai/mls'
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
const protocols = {
  app: {
    note: {
      type: 'event',
      retain: 'log',
      data: {
        type: 'object',
        properties: { text: { type: 'string' } },
        required: ['text'],
        additionalProperties: false,
      },
    },
  },
} as const satisfies DeviceProtocols
const waitFor = (callback: () => unknown) => vi.waitFor(callback, { timeout: 20_000 })

async function openDevice(wire: ReturnType<typeof wireFixture>) {
  const identity = await deviceIdentity()
  const world = createMemoryDeviceWorld()
  const received: Array<string> = []
  const open = async () => {
    const device = await createDevice({
      hubs: unpacedHubs(),
      identity,
      storage: await world.open(),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      protocols,
      handlers: () => ({
        app: {
          note: async ({ data }) => {
            received.push(data.text)
          },
        },
      }),
      createHubTransport: () => wire.openTransport(),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
        signController: async () => null,
      },
    })
    cleanup.push(() => device.dispose())
    return device
  }
  const outbox = async (groupID: string) => {
    const storage = await world.open()
    return (await storage.group(storage.base, groupID)).appOutbox.list()
  }
  return { identity, received, open, outbox }
}
const send = (device: Device<typeof protocols>, groupID: string, text: string) => {
  const group = device.group(groupID)
  if (group == null) throw new Error('Missing group')
  return group.protocol('app').dispatch('note', { data: { text } })
}

test('a local group moves to a hub, gains a member and survives a restart', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const a = await openDevice(wire)
  const b = await openDevice(wire)
  const alice = await a.open()
  const bob = await b.open()
  const group = await alice.createGroup()
  const token = await signLedgerEntry({
    identity: a.identity,
    entry: { type: 'app.value', groupID: group.id, subject: a.identity.id, value: 'local' },
  })
  await group.commitLedger({ tokens: [token] })
  await send(alice, group.id, 'local one')
  await send(alice, group.id, 'local two')
  await group.setHub({ hub: hubURL })
  expect(group.hubURL).toBe(hubURL)
  await send(alice, group.id, 'before the join')
  await waitFor(async () => expect(await a.outbox(group.id)).toEqual([]))

  const joined = await bob.join(await group.invite((await bob.prepareJoin()).request))
  expect((await joined.snapshot()).ledger.map((entry) => entry.token)).toContain(token)
  await send(alice, group.id, 'from alice')
  await send(bob, group.id, 'from bob')
  await waitFor(() => expect(b.received).toEqual(['from alice']))
  await waitFor(() => expect(a.received).toEqual(['from bob']))

  await alice.dispose()
  const restored = await a.open()
  expect(restored.group(group.id)?.hubURL).toBe(hubURL)
  await send(restored, group.id, 'after restart')
  await waitFor(() => expect(b.received).toEqual(['from alice', 'after restart']))
  expect(a.received).toEqual(['from bob'])
}, 90_000)

test('an anchored group keeps its hub', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const alice = await (await openDevice(wire)).open()
  const group = await alice.createGroup({ hub: hubURL })
  await expect(group.setHub({ hub: 'https://other.example/' })).rejects.toMatchObject({
    name: 'AnchoredHubChangeError',
    groupID: group.id,
  })
  await send(alice, group.id, 'still here')
  expect(group.hubURL).toBe(hubURL)
}, 60_000)
