import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { HubClient, type ReceiveMessage } from '@kumiai/hub-client'
import {
  type ConformanceLogHub,
  type ConformanceReceiveSubscription,
  testAckConformance,
  testLogHubConformance,
} from '@kumiai/hub-conformance'
import { type HubProtocol, hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createSharedHub } from '@kumiai/hub-tunnel'
import { fromB64, fromUTF, toB64, toB64U } from '@sozai/codec'
import { afterEach, expect, test } from 'vitest'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

const wireDisposals: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(wireDisposals.splice(0).map((dispose) => dispose()))
})

type WireLogHub = ConformanceLogHub & {
  redeliver: (subscriberDID: string) => void
  backingStoreID: () => Promise<string>
}

function createWireLogHub(options: {
  maxRetention: number
  maxDepth: number
  authorize?: AuthorizeHook
}): WireLogHub {
  const store = createMemoryStore({
    maxDepth: options.maxDepth,
    retention: { max: options.maxRetention },
  })
  const identity = randomIdentity()
  const first: HubTransports = new DirectTransports()
  const transports = [first]
  const hub = createHub({
    authorize: options.authorize,
    identity,
    store,
    transport: first.server,
    purge: false,
  })
  const clients = new Map<string, HubClient>()
  const aliases = new Map<string, string>()
  const topics = new Map<string, string>()
  const topicAliases = new Map<string, string>()
  function topic(label: string): string {
    let id = topics.get(label)
    if (id == null) {
      const bytes = new Uint8Array(32)
      bytes.set(fromUTF(label).subarray(0, 32))
      id = toB64U(bytes)
      topics.set(label, id)
      topicAliases.set(id, label)
    }
    return id
  }
  function client(did: string): HubClient {
    let value = clients.get(did)
    if (value == null) {
      const connection: HubTransports = clients.size === 0 ? first : new DirectTransports()
      if (clients.size !== 0) {
        transports.push(connection)
        hub.server.handle(connection.server)
      }
      const member = randomIdentity()
      aliases.set(member.id, did)
      value = new HubClient({
        client: new Client<HubProtocol>({
          identity: member,
          serverID: identity.id,
          transport: connection.client,
        }),
      })
      clients.set(did, value)
    }
    return value
  }
  function message(value: ReceiveMessage): StoredMessage {
    const { transition, node, ...frame } = value
    return {
      ...frame,
      senderDID: aliases.get(value.senderDID) as string,
      topicID: topicAliases.get(value.topicID) as string,
      payload: fromB64(value.payload),
      ...(node != null ? { nodeID: node } : {}),
      ...(transition != null
        ? {
            transition: {
              rotation: fromB64(transition.rotation),
              handover: transition.handover != null ? fromB64(transition.handover) : null,
              delegation: transition.delegation != null ? fromB64(transition.delegation) : null,
            },
          }
        : {}),
    }
  }
  async function request<T>(call: PromiseLike<T>): Promise<T> {
    try {
      return await call
    } catch (error) {
      if (error instanceof RequestError)
        throw hubErrorFromCode({ code: error.code, message: error.message }) ?? error
      throw error
    }
  }
  wireDisposals.push(async () => {
    await hub.server.dispose()
    await Promise.all(transports.map((connection) => connection.dispose()))
  })
  const shared = createSharedHub({
    hub: {
      info: async () => await client('did:key:info').info(),
      subscribe: async ({ subscriberDID: did, topicID: label, ...subscription }) => {
        subscription.ownerSignal?.throwIfAborted()
        const proof = await subscription.proof?.()
        await request(client(did).subscribe({ ...subscription, topicID: topic(label), proof }))
      },
      unsubscribe: async ({ subscriberDID: did, topicID: label }) => {
        await request(client(did).unsubscribe({ topicID: topic(label) }))
      },
      publish: async (params) => {
        const proof = await params.proof?.()
        return await request(
          client(params.senderDID).publish({
            ...params,
            topicID: topic(params.topicID),
            proof,
            ...(params.transition != null ? { rotation: toB64(params.transition.rotation) } : {}),
            ...(params.transition?.handover != null
              ? { handover: toB64(params.transition.handover) }
              : {}),
            ...(params.transition?.delegation != null
              ? { delegation: toB64(params.transition.delegation) }
              : {}),
          }),
        )
      },
      fetchTopic: async (params) => {
        const proof = await params.proof?.()
        const result = await request(
          client(params.subscriberDID).fetchTopic({
            ...params,
            topicID: topic(params.topicID),
            proof,
          }),
        )
        return { ...result, messages: result.messages.map(message) }
      },
      receive: ({ subscriberDID: did }) => {
        let stopped = false
        let channel: ReturnType<HubClient['receive']> | undefined
        return {
          async *[Symbol.asyncIterator]() {
            channel = client(did).receive()
            void Promise.resolve(channel).catch(() => {})
            const reader = channel.readable.getReader()
            try {
              while (!stopped) {
                const next = await reader.read()
                if (next.done || next.value == null) return
                yield message(next.value)
              }
            } finally {
              reader.releaseLock()
            }
          },
          return: () => {
            stopped = true
            channel?.close()
          },
          ack: async (sequenceID) => {
            await channel?.send({ ack: [sequenceID] })
          },
        }
      },
    } satisfies ConformanceLogHub,
  })
  wireDisposals.push(async () => shared.dispose())
  const active = new Map<ConformanceReceiveSubscription, string>()
  return {
    ...shared.hub,
    backingStoreID: () => store.storeID(),
    receive: (params) => {
      let subscription: ConformanceReceiveSubscription | undefined
      return {
        [Symbol.asyncIterator]: () => {
          subscription = shared.hub.receive(params)
          active.set(subscription, params.subscriberDID)
          return subscription[Symbol.asyncIterator]()
        },
        ack: (sequenceID) => subscription?.ack?.(sequenceID),
        return: () => {
          if (subscription == null) return
          subscription.return?.()
          active.delete(subscription)
        },
      }
    },
    redeliver: (subscriberDID) => {
      for (const [subscription, did] of active) {
        if (did !== subscriberDID) continue
        subscription.return?.()
        active.delete(subscription)
      }
    },
  }
}

testLogHubConformance<WireLogHub>({
  supportsInfo: true,
  label: 'HubClient over hub-server wire',
  expectedStoreID: (hub) => hub.backingStoreID(),
  createHub: (options): WireLogHub => createWireLogHub({ ...options, authorize: () => true }),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})

testAckConformance<WireLogHub>({
  label: 'shared HubClient over hub-server wire',
  createHub: (options): WireLogHub => createWireLogHub({ ...options, authorize: () => true }),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub, subscriberDID }) => hub.redeliver(subscriberDID),
})

test('shared wire claims preserve abandoned mail across lane reopening', async () => {
  const hub = createWireLogHub({
    authorize: () => true,
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
  })
  const subscriberDID = 'did:key:bob'
  const topicID = 'topic:shared-claims'
  await hub.subscribe({ subscriberDID, topicID })
  const first = hub.receive({ subscriberDID, topicID })
  const second = hub.receive({ subscriberDID, topicID })
  const firstIterator = first[Symbol.asyncIterator]()
  const secondIterator = second[Symbol.asyncIterator]()
  const publish = (byte: number) => {
    return hub.publish({ senderDID: 'did:key:alice', topicID, payload: new Uint8Array([byte]) })
  }
  const acknowledged = await publish(1)
  const abandoned = await publish(2)
  const lateAcknowledged = await publish(3)
  for (const frame of [acknowledged, abandoned, lateAcknowledged]) {
    expect((await firstIterator.next()).value?.sequenceID).toBe(frame.sequenceID)
    expect((await secondIterator.next()).value?.sequenceID).toBe(frame.sequenceID)
  }
  await first.ack?.(acknowledged.sequenceID)
  await second.ack?.(acknowledged.sequenceID)
  await first.ack?.(abandoned.sequenceID)
  second.return?.()
  await first.ack?.(lateAcknowledged.sequenceID)
  hub.redeliver(subscriberDID)
  const reopened = hub.receive({ subscriberDID, topicID })
  const iterator = reopened[Symbol.asyncIterator]()
  const sentinel = await publish(4)
  expect((await iterator.next()).value?.sequenceID).toBe(abandoned.sequenceID)
  await reopened.ack?.(abandoned.sequenceID)
  expect((await iterator.next()).value?.sequenceID).toBe(lateAcknowledged.sequenceID)
  await reopened.ack?.(lateAcknowledged.sequenceID)
  expect((await iterator.next()).value?.sequenceID).toBe(sentinel.sequenceID)
  await reopened.ack?.(sentinel.sequenceID)
  hub.redeliver(subscriberDID)
  const final = hub.receive({ subscriberDID, topicID })
  const finalIterator = final[Symbol.asyncIterator]()
  const fresh = await publish(5)
  expect((await finalIterator.next()).value?.sequenceID).toBe(fresh.sequenceID)
})

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>
