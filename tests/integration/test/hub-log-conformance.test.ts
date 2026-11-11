import { randomIdentity } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { fromUTF, toB64U } from '@sozai/codec'
import { afterEach, describe } from 'vitest'

// hub-server already declares the conformance dependency, so its build orders these declarations.
import {
  type ConformanceLogHub,
  testAckConformance,
  testLogHubConformance,
  testTopicAuthorizationConformance,
} from '../../../packages/hub-conformance/lib/index.js'
import { fixtureTopic } from './fixture-topic.js'
import { startHttpHub } from './fixtures/http-hub.js'
import { createWireHub, type WireConnection } from './log-hub-over-wire.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

const wireDisposals: Array<() => Promise<void>> = []
afterEach(async () => {
  await Promise.all(wireDisposals.splice(0).map((dispose) => dispose()))
})

type ReconnectableLogHub = ConformanceLogHub & { reconnect: (did: string) => Promise<void> }

async function createWireLogHub(
  options: {
    maxRetention: number
    maxDepth: number
  },
  connection: 'direct' | 'http',
): Promise<ReconnectableLogHub> {
  const hub =
    connection === 'http'
      ? await startHttpHub({
          store: { maxDepth: options.maxDepth, maxRetention: options.maxRetention },
        })
      : createWireHub({ maxDepth: options.maxDepth, retentionSeconds: options.maxRetention })
  const members = new Map<string, ReturnType<typeof randomIdentity>>()
  const clients = new Map<string, WireConnection>()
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
  function client(did: string): WireConnection {
    let value = clients.get(did)
    if (value == null) {
      const member = members.get(did) ?? randomIdentity()
      members.set(did, member)
      aliases.set(member.id, did)
      value = hub.connect(member)
      clients.set(did, value)
    }
    return value
  }
  function message(value: {
    sequenceID: string
    senderDID: string
    topicID: string
    payload: Uint8Array
    logPosition?: string
  }): StoredMessage {
    return {
      ...value,
      senderDID: aliases.get(value.senderDID) as string,
      topicID: topicAliases.get(value.topicID) as string,
      payload: value.payload,
    }
  }
  wireDisposals.push(hub.dispose)
  return {
    reconnect: async (did) => {
      await clients.get(did)?.disconnect()
      clients.delete(did)
      client(did)
    },
    subscribe: async ({ subscriberDID: did, topicID: label, ...subscription }) => {
      await client(did).subscribe({ subscriberDID: did, topicID: topic(label), ...subscription })
    },
    unsubscribe: async ({ subscriberDID: did, topicID: label }) => {
      await client(did).unsubscribe?.({ subscriberDID: did, topicID: topic(label) })
    },
    publish: (params) =>
      client(params.senderDID).publish({ ...params, topicID: topic(params.topicID) }),
    fetchTopic: async (params) => {
      const result = await client(params.subscriberDID).fetchTopic({
        ...params,
        topicID: topic(params.topicID),
      })
      return { ...result, messages: result.messages.map(message) }
    },
    receive: ({ subscriberDID: did }) => {
      let subscription: ReturnType<WireConnection['receive']> | undefined
      return {
        async *[Symbol.asyncIterator]() {
          subscription = client(did).receive({ subscriberDID: did })
          for await (const value of subscription) yield message(value)
        },
        return: () => subscription?.return?.(),
        ack: (sequenceID) => subscription?.ack?.(sequenceID),
      }
    },
  }
}

describe.each(['direct', 'http'] as const)('hub contracts over %s', (connection) => {
  testLogHubConformance({
    label: `HubClient over ${connection}`,
    createHub: (options) => createWireLogHub(options, connection),
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
    reconnect: (hub, did) => hub.reconnect(did),
  })

  testAckConformance({
    label: `HubClient over ${connection}`,
    createHub: (options) => createWireLogHub(options, connection),
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
    redeliver: ({ hub, subscriberDID }) => hub.reconnect(subscriberDID),
  })

  testTopicAuthorizationConformance({
    createFixture: async () => {
      const commitTopicID = fixtureTopic('opaque-commit')
      const checkpointTopicID = fixtureTopic('opaque-checkpoint')
      const deniedIdentity = randomIdentity()
      let revoked = false
      const wire = await (connection === 'http' ? startHttpHub : createWireHub)({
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
})
