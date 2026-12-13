import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { createHubLike, HubClient, type ReconnectingDeviceHub } from '@kumiai/hub-client'
import type { HubProtocol, StoredMessage } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import type { GroupMLS, GroupMLSProcessCommitParams } from '@kumiai/rpc'
import { createRuntime } from '@sozai/runtime'

export function mapCommitTopic({
  adapter,
  realMLS,
  localTopic,
  boundTopic,
  deliverCommit = () => true,
}: {
  adapter: LogHub
  realMLS: GroupMLS
  localTopic: string
  boundTopic: string
  deliverCommit?: (message: StoredMessage) => boolean
}) {
  const outbound = (topicID: string) => (topicID === localTopic ? boundTopic : topicID)
  const inbound = (message: StoredMessage): StoredMessage => {
    return message.topicID === boundTopic ? { ...message, topicID: localTopic } : message
  }
  const live: Array<StoredMessage> = []
  const fetched: Array<StoredMessage> = []
  const published: Array<{ sequenceID: string }> = []
  const delegatedAttempts: Array<HubPublishParams> = []
  const delegatedPublications: Array<{ params: HubPublishParams; sequenceID: string }> = []
  const errors: Array<unknown> = []
  const processed: Array<GroupMLSProcessCommitParams> = []
  const hub: LogHub = {
    info: adapter.info?.bind(adapter),
    events: adapter.events,
    chain: adapter.chain,
    subscribe: (params) => adapter.subscribe({ ...params, topicID: outbound(params.topicID) }),
    unsubscribe: (params) => {
      return adapter.unsubscribe?.({ ...params, topicID: outbound(params.topicID) })
    },
    publish: async (params) => {
      if (params.transition?.delegation != null) delegatedAttempts.push(params)
      try {
        const result = await adapter.publish({ ...params, topicID: outbound(params.topicID) })
        published.push(result)
        if (params.transition?.delegation != null) delegatedPublications.push({ params, ...result })
        return result
      } catch (error) {
        errors.push(error)
        throw error
      }
    },
    fetchTopic: async (params) => {
      const result = await adapter.fetchTopic({
        ...params,
        topicID: outbound(params.topicID),
        ...(params.topicID === localTopic ? { bound: true } : {}),
      })
      fetched.push(...result.messages.filter((message) => message.topicID === boundTopic))
      return {
        ...result,
        messages: result.messages
          .filter((message) => message.topicID !== boundTopic || deliverCommit(message))
          .map(inbound),
      }
    },
    receive: (params) => {
      const subscription = adapter.receive(params)
      return {
        return: subscription.return?.bind(subscription),
        ack: subscription.ack?.bind(subscription),
        async *[Symbol.asyncIterator]() {
          for await (const message of subscription) {
            if (message.topicID === boundTopic) live.push(message)
            if (message.topicID !== boundTopic || deliverCommit(message)) yield inbound(message)
          }
        },
      }
    },
  }
  const mls: GroupMLS = {
    ...realMLS,
    processCommit: async (params) => {
      processed.push(params)
      return realMLS.processCommit({
        ...params,
        ...(params.transition == null
          ? {}
          : { transition: { ...params.transition, topicID: outbound(params.transition.topicID) } }),
      })
    },
  }
  return {
    hub,
    mls,
    live,
    fetched,
    published,
    errors,
    processed,
    delegatedPublications,
    delegatedAttempts,
  }
}

type WireTransport = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

export function wireFixture(
  cleanup: Array<() => Promise<unknown>>,
  initialNow = Math.floor(Date.now() / 1000),
) {
  let now = initialNow
  const identity = randomIdentity()
  const first: WireTransport = new DirectTransports()
  const transports = [first]
  const store = createMemoryStore()
  const hub = createHub({
    identity,
    signReply: true,
    replay: { now: () => Date.now() },
    monotonicNow: () => Date.now(),
    store,
    transport: first.server,
    purge: false,
    now: () => now,
  })
  let firstUsed = false
  cleanup.push(async () => {
    await hub.server.dispose()
    await Promise.all(transports.map((transport) => transport.dispose()))
  })
  const connect = (memberIdentity: OwnIdentity) => {
    let current = first
    const clients: Array<Client<HubProtocol>> = []
    const newClient = () => {
      if (firstUsed) {
        current = new DirectTransports()
        transports.push(current)
        hub.server.handle(current.server)
      }
      firstUsed = true
      const client = new Client<HubProtocol>({
        identity: memberIdentity,
        serverID: identity.id,
        transport: current.client,
      })
      clients.push(client)
      return client
    }
    const raw = new HubClient({ client: newClient() })
    const adapter = createHubLike({
      localDID: memberIdentity.id,
      runtime: createRuntime(),
      authenticatedHub: {
        identity: memberIdentity,
        getHubDID: () => identity.id,
        createTransport: () => {
          current = new DirectTransports()
          transports.push(current)
          hub.server.handle(current.server)
          return current.client
        },
      },
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      pacer: { acquire: async () => {} },
    })
    cleanup.push(async () => {
      await adapter.dispose()
      await Promise.all(clients.map((client) => client.dispose()))
    })
    return { raw, adapter, disconnect: () => current.dispose() }
  }
  return {
    store,
    identity,
    connect,
    now: () => now,
    advance: () => {
      now += 301
    },
  }
}

export type Connection = {
  raw: HubClient
  adapter: ReconnectingDeviceHub
  disconnect: () => Promise<void>
}

export type Wire = {
  identity: OwnIdentity
  connect: (identity: OwnIdentity) => Connection
  now: () => number
  advance: () => void
}
