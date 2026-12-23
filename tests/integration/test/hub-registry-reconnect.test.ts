import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { createHubRegistry } from '@kumiai/device'
import { HubClient } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

test('shared leases reconnect once and preserve another lease inbox and acknowledgements', async () => {
  const serverIdentity = randomIdentity()
  const identity = randomIdentity()
  const wires: Array<
    DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
  > = []
  const store = createMemoryStore()
  const wire = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  wires.push(wire)
  const server = createHub({
    identity: serverIdentity,
    store,
    transport: wire.server,
    authorize: () => true,
    signReply: true,
    purge: false,
  })
  let connections = 0
  const transport = () => {
    if (connections++ === 0) return wire.client
    const next = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    wires.push(next)
    server.server.handle(next.server)
    return next.client
  }
  const params = {
    hubURL: 'https://hub.example',
    runtime: createRuntime(),
    localDID: identity.id,
    ackFlushMs: 60_000,
    authenticatedHub: {
      identity,
      getHubDID: () => serverIdentity.id,
      createTransport: transport,
    },
  }
  const registry = createHubRegistry()
  const first = registry.acquire(params)
  const second = registry.acquire(params)
  const sender = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: serverIdentity.id,
    transport: transport(),
  })
  const topicID = 'A'.repeat(43)
  const topic = { subscriberDID: identity.id, topicID }
  const subscription = second.receive({ subscriberDID: identity.id, topicID })
  const iterator = subscription[Symbol.asyncIterator]()
  try {
    await second.subscribe(topic)
    const publish = () =>
      new HubClient({ client: sender }).publish({ topicID, payload: new Uint8Array([5]) })
    await publish()
    const before = await iterator.next()
    if (before.done) throw new Error('Inbox ended')
    await subscription.ack?.(before.value.sequenceID)
    const count = connections
    await Promise.all([first.reconnect(), second.reconnect()])
    expect(connections).toBe(count + 1)
    await expect
      .poll(async () => (await store.fetch({ recipientDID: identity.id })).messages.length, {
        timeout: 20_000,
      })
      .toBe(0)
    await first.dispose()
    await publish()
    const after = await iterator.next()
    expect(after.done).toBe(false)
    if (!after.done) expect(after.value.payload).toEqual(new Uint8Array([5]))
    expect(second.connected).toBe(true)
  } finally {
    await first.dispose()
    await second.dispose()
    await sender.dispose()
    await server.server.dispose()
    await Promise.all(wires.map((item) => item.dispose()))
  }
}, 30_000)
