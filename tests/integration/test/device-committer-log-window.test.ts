import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { Transport, type TransportType } from '@enkaku/transport'
import { createDevice } from '@kumiai/device'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { hubKeyPairFromSeed } from '@kumiai/hub-chain'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { wireFixture } from './fixtures/delegated-recovery.js'
import { deviceIdentity, unpacedHubs } from './fixtures/device.js'

type Incoming = AnyServerMessageOf<HubProtocol>
type Outgoing = AnyClientMessageOf<HubProtocol>

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close()
})
const key = hubKeyPairFromSeed(new Uint8Array(32).fill(91))
const protocols = {
  app: {
    ping: {
      type: 'event',
      retain: 'log',
      data: { type: 'object', properties: { n: { type: 'number' } }, required: ['n'] },
    },
  },
} as const

function createSubscribeGate() {
  const gate = Promise.withResolvers<void>()
  let armed = false
  let closed = false
  let held = 0
  const wrap = (inner: TransportType<Incoming, Outgoing>): TransportType<Incoming, Outgoing> =>
    new Transport<Incoming, Outgoing>({
      stream: {
        readable: new ReadableStream<Incoming>({
          pull: async (controller) => {
            const next = await inner.read()
            if (next.done) controller.close()
            else controller.enqueue(next.value)
          },
          cancel: () => inner.dispose(),
        }),
        writable: new WritableStream<Outgoing>({
          write: async (message) => {
            const { payload } = message
            if (closed && 'prc' in payload && payload.prc === 'hub/v1/subscribe') {
              held++
              void gate.promise.then(() => inner.write(message)).catch(() => {})
              return
            }
            await inner.write(message)
            if (armed && 'prc' in payload && payload.prc === 'hub/v1/publish') closed = true
          },
          close: () => inner.dispose(),
          abort: () => inner.dispose(),
        }),
      },
    })
  return {
    wrap,
    held: () => held,
    arm: () => {
      armed = true
    },
    open: () => {
      closed = false
      armed = false
      gate.resolve()
    },
  }
}

for (const anchored of [false, true]) {
  test(`a committer receives a logged event published before its new subscription, anchored ${anchored}`, async () => {
    const wire = wireFixture(cleanup, { chains: anchored, authorize: () => true })
    const gate = createSubscribeGate()
    const received: Array<unknown> = []
    const open = async (committer: boolean) => {
      const identity = await deviceIdentity()
      const device = await createDevice({
        hubs: unpacedHubs(),
        identity,
        storage: await createMemoryDeviceWorld().open(),
        runtime: createRuntime({
          fetch: async () => Response.json({ did: wire.identity.id, protocols: {} }),
        }),
        protocols,
        handlers: () => ({
          app: {
            ping: async ({ data }) => {
              if (committer) received.push(data)
            },
          },
        }),
        createHubTransport: () =>
          committer ? gate.wrap(wire.openTransport()) : wire.openTransport(),
        controllerSigner: {
          controllerKey: async () => ({ alg: 'Ed25519' as const, bytes: key.publicKey }),
          signController: async () => null,
        },
      })
      cleanup.push(() => device.dispose())
      return { device, did: identity.id }
    }
    const { device: alice } = await open(true)
    const { device: bob, did: bobDID } = await open(false)
    const { device: carol } = await open(false)
    const a = await alice.createGroup({ hub: 'https://hub.example/', anchored })
    const b = await bob.join(await a.invite((await bob.prepareJoin()).request))
    await b.protocol('app').dispatch('ping', { data: { n: 1 } })
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }]), { timeout: 20_000 })
    const { request } = await carol.prepareJoin()

    gate.arm()
    const inviting = a.invite(request)
    await vi.waitFor(async () => expect((await b.snapshot()).members).toHaveLength(3), {
      timeout: 20_000,
    })
    await vi.waitFor(() => expect(gate.held()).toBeGreaterThan(0), { timeout: 20_000 })
    const logged = () =>
      wire.publicationAttempts.filter(
        ({ senderDID, retain }) => senderDID === bobDID && retain === 'log',
      ).length
    const before = logged()
    await b.protocol('app').dispatch('ping', { data: { n: 2 } })
    await vi.waitFor(() => expect(logged()).toBeGreaterThan(before), { timeout: 20_000 })
    gate.open()
    await inviting
    await vi.waitFor(() => expect(received).toEqual([{ n: 1 }, { n: 2 }]), { timeout: 20_000 })
  }, 60_000)
}
