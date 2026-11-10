import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import { type HubProtocol, hubErrorFromCode, type StoredMessage } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { fromB64, fromUTF, toB64U } from '@sozai/codec'
import { afterEach } from 'vitest'

// hub-server already declares the conformance dependency, so its build orders these declarations.
import {
  type ConformanceLogHub,
  testAckConformance,
  testLogHubConformance,
  testTopicAuthorizationConformance,
} from '../../../packages/hub-conformance/lib/index.js'
import { fixtureTopic } from './fixture-topic.js'
import { createWireHub } from './log-hub-over-wire.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

const wireDisposals: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(wireDisposals.splice(0).map((dispose) => dispose()))
})

type ReconnectableLogHub = ConformanceLogHub & { reconnect: (did: string) => Promise<void> }

function createWireLogHub(options: {
  maxRetention: number
  maxDepth: number
}): ReconnectableLogHub {
  const store = createMemoryStore({
    maxDepth: options.maxDepth,
    retention: { max: options.maxRetention },
  })
  const identity = randomIdentity()
  const first: HubTransports = new DirectTransports()
  const transports = [first]
  const hub = createHub({ identity, store, transport: first.server, purge: false })
  let firstUsed = false
  const members = new Map<string, ReturnType<typeof randomIdentity>>()
  const clients = new Map<string, HubClient>()
  const aliases = new Map<string, string>()
  const connections = new Map<string, HubTransports>()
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
      const connection: HubTransports = firstUsed ? new DirectTransports() : first
      if (firstUsed) {
        transports.push(connection)
        hub.server.handle(connection.server)
      }
      firstUsed = true
      const member = members.get(did) ?? randomIdentity()
      members.set(did, member)
      aliases.set(member.id, did)
      value = new HubClient({
        client: new Client<HubProtocol>({
          identity: member,
          serverID: identity.id,
          transport: connection.client,
        }),
      })
      connections.set(did, connection)
      clients.set(did, value)
    }
    return value
  }
  function message(value: {
    sequenceID: string
    senderDID: string
    topicID: string
    payload: string
    logPosition?: string
  }): StoredMessage {
    return {
      ...value,
      senderDID: aliases.get(value.senderDID) as string,
      topicID: topicAliases.get(value.topicID) as string,
      payload: fromB64(value.payload),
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
  return {
    reconnect: async (did) => {
      const connection = connections.get(did)
      if (connection != null) await connection.dispose()
      connections.delete(did)
      clients.delete(did)
    },
    subscribe: async ({ subscriberDID: did, topicID: label, ...subscription }) => {
      await request(client(did).subscribe({ topicID: topic(label), ...subscription }))
    },
    unsubscribe: async ({ subscriberDID: did, topicID: label }) => {
      await request(client(did).unsubscribe({ topicID: topic(label) }))
    },
    publish: (params) =>
      request(client(params.senderDID).publish({ ...params, topicID: topic(params.topicID) })),
    fetchTopic: async (params) => {
      const result = await request(
        client(params.subscriberDID).fetchTopic({ ...params, topicID: topic(params.topicID) }),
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
  }
}

testLogHubConformance({
  label: 'HubClient over hub-server wire',
  createHub: createWireLogHub,
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  reconnect: (hub, did) => hub.reconnect(did),
})

testAckConformance({
  label: 'HubClient over hub-server wire',
  createHub: createWireLogHub,
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  redeliver: ({ hub, subscriberDID }) => hub.reconnect(subscriberDID),
})

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

testTopicAuthorizationConformance({
  createFixture: async () => {
    const commitTopicID = fixtureTopic('opaque-commit')
    const checkpointTopicID = fixtureTopic('opaque-checkpoint')
    const deniedIdentity = randomIdentity()
    let revoked = false
    const wire = createWireHub({
      authorize: (request) => {
        if (!('topicID' in request)) return true
        return !(revoked && request.did === deniedIdentity.id)
      },
    })
    const sender = wire.connect(randomIdentity())
    const recipient = wire.connect(randomIdentity())
    const denied = wire.connect(deniedIdentity)
    for (const topicID of [commitTopicID, checkpointTopicID]) {
      await denied.subscribe({ subscriberDID: deniedIdentity.id, topicID, retention: 604_800 })
    }
    revoked = true
    return {
      commitTopicID,
      checkpointTopicID,
      allowed: { ...recipient, publish: sender.publish },
      denied,
      dispose: wire.dispose,
    }
  },
})
