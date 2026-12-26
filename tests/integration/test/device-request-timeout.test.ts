import { Client } from '@enkaku/client'
import { normalizeDID, randomIdentity } from '@kokuin/token'
import { createDevice, createHubRegistry } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { createHubLike, HubClient } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { signLedgerEntry } from '@kumiai/mls'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})

type Wire = ReturnType<typeof wireFixture>
const pacer = { acquire: async () => {} }

function holdPublish(wire: Wire, did: string) {
  const publish = wire.store.publish.bind(wire.store)
  const release = Promise.withResolvers<void>()
  const attempts: Array<string | undefined> = []
  let armed = false
  wire.store.publish = async (params) => {
    if (armed && normalizeDID(params.senderDID) === normalizeDID(did)) {
      attempts.push(params.publishID)
      await release.promise
    }
    return await publish(params)
  }
  return {
    attempts,
    arm: () => {
      armed = true
    },
    release: () => release.resolve(),
  }
}

test('a request that the hub never answers times out without closing the receive lane', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const identity = randomIdentity()
  const topicID = 'A'.repeat(43)
  let connections = 0
  const registry = createHubRegistry({
    requestTimeoutMs: 1000,
    create: (params) => createHubLike({ ...params, pacer }),
  })
  const hub = registry.acquire({
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: identity.id,
    authenticatedHub: {
      identity,
      getHubDID: () => wire.identity.id,
      createTransport: () => {
        connections++
        return wire.openTransport()
      },
    },
  })
  const held = holdPublish(wire, identity.id)
  cleanup.push(async () => {
    held.release()
    await hub.dispose()
  })
  const received = hub.receive({ subscriberDID: identity.id, topicID })[Symbol.asyncIterator]()
  await hub.subscribe({ subscriberDID: identity.id, topicID })
  const next = received.next()
  held.arm()
  await expect(
    hub.publish({ senderDID: identity.id, topicID, payload: new Uint8Array([1]) }),
  ).rejects.toMatchObject({ reason: 'REQUEST_TIMEOUT', category: 'outcomeUnknown' })
  const client = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: wire.identity.id,
    transport: wire.openTransport(),
  })
  cleanup.push(() => client.dispose())
  await new HubClient({ client }).publish({ topicID, payload: new Uint8Array([5]) })
  expect((await next).value?.payload).toEqual(new Uint8Array([5]))
  expect(connections).toBe(1)
}, 30_000)

test('a commit whose publish times out has an unknown outcome and settles under its publish ID', async () => {
  const wire = wireFixture(cleanup, { chains: false, authorize: () => true })
  const identity = await deviceIdentity()
  const storage = await createMemoryDeviceWorld().open()
  const admitted: Array<string> = []
  const installed: Array<string | undefined> = []
  const commitLost = vi.fn(async () => {})
  const device = await createDevice({
    identity,
    storage,
    runtime: createRuntime({
      fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
    }),
    protocols: {},
    handlers: () => ({}),
    createHubTransport: () => wire.openTransport(),
    hubs: createHubRegistry({ create: (params) => createHubLike({ ...params, pacer }) }),
    requestTimeoutMs: 2000,
    hooks: {
      commitLost,
      admitCommit: async (_tx, { publishID }) => {
        admitted.push(publishID)
      },
      stateChanged: async (_tx, { cause, publishID }) => {
        if (cause === 'ownCommit') installed.push(publishID)
      },
    },
  })
  const held = holdPublish(wire, identity.id)
  cleanup.push(async () => {
    held.release()
    await device.dispose()
  })
  const group = await device.createGroup({ hub: 'https://hub.example/', anchored: false })
  const { epoch } = await group.snapshot()
  const token = await signLedgerEntry({
    identity,
    entry: { type: 'app.value', groupID: group.id, subject: identity.id, value: true },
  })
  held.arm()
  await expect(group.commitLedger({ tokens: [token] })).rejects.toMatchObject({
    reason: 'REQUEST_TIMEOUT',
    category: 'outcomeUnknown',
  })
  const { commitJournal } = await storage.group(storage.base, group.id)
  expect((await commitJournal.get())?.publishID).toBe(admitted[0])
  expect(commitLost).not.toHaveBeenCalled()
  expect((await group.snapshot()).epoch).toBe(epoch)
  held.release()
  await vi.waitFor(async () => expect(await commitJournal.get()).toBeNull(), { timeout: 30_000 })
  expect((await group.snapshot()).epoch).toBe(epoch + 1)
  const publishIDs = [...new Set(admitted)]
  expect(publishIDs).toHaveLength(1)
  expect(installed).toEqual(publishIDs)
  expect(new Set(held.attempts)).toEqual(new Set(admitted))
  expect(commitLost).not.toHaveBeenCalled()
}, 60_000)
