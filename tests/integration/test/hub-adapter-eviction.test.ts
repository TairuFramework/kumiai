import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { createHubLike } from '@kumiai/hub-client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { fixtureTopic } from './fixture-topic.js'

const cleanups: Array<() => Promise<unknown>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

function createTestHub(authorize?: AuthorizeHook) {
  const identity = randomIdentity()
  const store = createMemoryStore()
  const connect = () => {
    return new DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>()
  }
  const first = connect()
  const hub = createHub({ authorize, identity, store, transport: first.server, purge: false })
  cleanups.push(async () => {
    await hub.dispose()
    await first.dispose()
  })

  function createAdapter(localIdentity: OwnIdentity) {
    let connections = 0
    let held: Promise<void> | undefined
    let current: Client<HubProtocol> | undefined
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: localIdentity.id,
      createClient: async () => {
        connections++
        await held
        const transports = connect()
        hub.server.handle(transports.server)
        current = new Client<HubProtocol>({
          transport: transports.client,
          identity: localIdentity,
          serverID: identity.id,
        })
        return current
      },
      backoffBaseMs: 5,
      backoffMaxMs: 10,
      backoffJitter: 0,
    })
    cleanups.push(() => adapter.dispose())
    return {
      adapter,
      connections: () => connections,
      disconnect: async () => {
        let reconnect = () => {}
        held = new Promise<void>((resolve) => {
          reconnect = resolve
        })
        await current?.dispose()
        return reconnect
      },
    }
  }

  return { store, createAdapter }
}

type Adapter = ReturnType<ReturnType<typeof createTestHub>['createAdapter']>['adapter']

function collect({ adapter, did, seen }: { adapter: Adapter; did: string; seen: Set<number> }) {
  const subscription = adapter.receive({ subscriberDID: did })
  void (async () => {
    for await (const message of subscription) {
      seen.add(message.payload[0] as number)
      subscription.ack?.(message.sequenceID)
    }
  })().catch(() => {})
}

describe('two adapters under one DID', () => {
  test('evict each other but lose no message on an established subscription', async () => {
    const { createAdapter } = createTestHub(() => true)
    const device = randomIdentity()
    const sender = randomIdentity()
    const topicID = fixtureTopic('eviction')
    const first = createAdapter(device)
    const second = createAdapter(device)
    const publisher = createAdapter(sender)
    const seen = new Set<number>()

    collect({ adapter: first.adapter, did: device.id, seen })
    await first.adapter.subscribe({ subscriberDID: device.id, topicID })
    collect({ adapter: second.adapter, did: device.id, seen })

    const count = 60
    for (let index = 0; index < count; index++) {
      await publisher.adapter.publish({
        senderDID: sender.id,
        topicID,
        payload: new Uint8Array([index]),
        retain: 'mailbox',
      })
      await new Promise((resolve) => setTimeout(resolve, 3))
    }

    await vi.waitFor(() => expect(seen.size).toBe(count), { timeout: 5000 })
    expect(first.connections() + second.connections()).toBeGreaterThan(4)
  })
})

test('a subscribe made while reconnecting receives only messages published after it reaches the hub', async () => {
  const { store, createAdapter } = createTestHub(() => true)
  const device = randomIdentity()
  const sender = randomIdentity()
  const topicID = fixtureTopic('reconnecting')
  const receiver = createAdapter(device)
  const publisher = createAdapter(sender)
  const seen = new Set<number>()
  const publish = (value: number) => {
    return publisher.adapter.publish({
      senderDID: sender.id,
      topicID,
      payload: new Uint8Array([value]),
      retain: 'mailbox',
    })
  }

  collect({ adapter: receiver.adapter, did: device.id, seen })
  await receiver.adapter.subscribe({
    subscriberDID: device.id,
    topicID: fixtureTopic('established'),
  })
  const reconnect = await receiver.disconnect()
  await vi.waitFor(() => expect(receiver.connections()).toBe(2))

  await receiver.adapter.subscribe({ subscriberDID: device.id, topicID })
  expect(await store.getSubscribers({ topicID })).toEqual([])
  await publish(1)

  reconnect()
  await receiver.adapter.fetchTopic({ subscriberDID: device.id, topicID })
  expect(await store.getSubscribers({ topicID })).toEqual([device.id])
  await publish(2)

  await vi.waitFor(() => expect(seen).toEqual(new Set([2])))
})
