import { createDevice, createHubRegistry, type Device, type DeviceProtocols } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import { sleep } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = {
  app: { note: { type: 'event', data: { type: 'object' } } },
} as const satisfies DeviceProtocols
const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

test('a presence query on a group with a refused activation is refused without a wait', async () => {
  const wire = wireFixture(cleanup, { authorize: () => true })
  const open = async (): Promise<Device<typeof protocols>> => {
    const device = await createDevice({
      identity: await deviceIdentity(),
      storage: await createMemoryDeviceWorld().open(),
      protocols,
      handlers: () => ({ app: { note: () => {} } }),
      runtime: createRuntime({
        fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
      }),
      controllerSigner: {
        controllerKey: async () => ({ alg: 'Ed25519', bytes: key.publicKey }),
        signController: async () => null,
      },
      hubs: createHubRegistry({
        create: (params) => createHubLike({ ...params, pacer: { acquire: async () => {} } }),
      }),
      createHubTransport: () => wire.openTransport(),
    })
    cleanup.push(() => device.dispose())
    return device
  }
  const alice = await open()
  const bob = await open()
  const group = await alice.createGroup({ hub: 'https://hub.example/', anchored: true })
  await bob.join(await group.invite((await bob.prepareJoin()).request))
  await vi.waitFor(() => expect(group.health().activation).toBe('active'), 20_000)
  const send = () => group.protocol('app').dispatch('note', { data: {} })
  await vi.waitFor(send, 20_000)
  const topicID = wire.publicationAttempts.at(-1)?.topicID
  if (topicID == null) throw new Error('Missing application topic')
  wire.loseBinding(topicID)
  await expect(send()).rejects.toThrow()
  await wire.restart()
  await vi.waitFor(() => expect(group.health().activation).toBe('refused'), 20_000)
  const query = group.members.query({ timeoutMs: 3000 }).then(
    () => 'answered',
    () => 'refused',
  )
  expect(await Promise.race([query, sleep(700).then(() => 'waited')])).toBe('refused')
}, 60_000)
