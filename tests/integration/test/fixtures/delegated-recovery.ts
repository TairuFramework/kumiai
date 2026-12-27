import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import {
  type MultiKeyIdentity,
  normalizeDID,
  randomIdentity,
  type SigningIdentity,
} from '@kokuin/token'
import type { HubRegistry } from '@kumiai/device'
import type { CreateAuthenticatedHubLikeParams } from '@kumiai/hub-client'
import { createHubLike, HubClient, type ReconnectingDeviceHub } from '@kumiai/hub-client'
import type { HubProtocol, PublishParams, StoredMessage } from '@kumiai/hub-protocol'
import {
  InvalidStatementError,
  RateLimitedError,
  StaleViewError,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import type { GroupMLS, GroupMLSProcessCommitParams } from '@kumiai/rpc'
import { raceSignal, sleep } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'

export function observeCommitTraffic({
  adapter,
  realMLS,
  boundTopic,
  deliverCommit = () => true,
}: {
  adapter: LogHub
  realMLS: GroupMLS
  boundTopic: string
  deliverCommit?: (message: StoredMessage) => boolean
}) {
  const live: Array<StoredMessage> = []
  const fetched: Array<StoredMessage> = []
  const published: Array<{ sequenceID: string }> = []
  const delegatedAttempts: Array<HubPublishParams> = []
  const delegatedPublications: Array<{ params: HubPublishParams; sequenceID: string }> = []
  const errors: Array<unknown> = []
  const processed: Array<GroupMLSProcessCommitParams> = []
  const hub: LogHub = {
    info: adapter.info?.bind(adapter),
    get connectionGate() {
      return adapter.connectionGate
    },
    events: adapter.events,
    chain: adapter.chain,
    subscribe: (params) => adapter.subscribe(params),
    unsubscribe: (params) => {
      return adapter.unsubscribe?.(params)
    },
    publish: async (params) => {
      if (params.transition?.delegation != null) delegatedAttempts.push(params)
      try {
        const result = await adapter.publish(params)
        published.push(result)
        if (params.transition?.delegation != null) delegatedPublications.push({ params, ...result })
        return result
      } catch (error) {
        errors.push(error)
        throw error
      }
    },
    fetchTopic: async (params) => {
      const result = await adapter.fetchTopic(params)
      fetched.push(...result.messages.filter((message) => message.topicID === boundTopic))
      return {
        ...result,
        messages: result.messages.filter(
          (message) => message.topicID !== boundTopic || deliverCommit(message),
        ),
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
            if (message.topicID !== boundTopic || deliverCommit(message)) yield message
          }
        },
      }
    },
  }
  const mls: GroupMLS = {
    ...realMLS,
    processCommit: async (params) => {
      processed.push(params)
      return realMLS.processCommit(params)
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
  options: {
    now?: number
    clock?: () => number
    authorize?: AuthorizeHook
    registry?: HubRegistry
    chains?: boolean
    signReply?: boolean
    ackFlushMs?: number
  } = {},
) {
  let now = options.now ?? Math.floor(Date.now() / 1000)
  const clock = options.clock ?? (() => now)
  let identity = randomIdentity()
  const first: WireTransport = new DirectTransports()
  const transports = [first]
  let store = createMemoryStore()
  const connectionCounts = new Map<string, number>()
  const publicationAttempts: Array<PublishParams> = []
  const limitedTopics = new Set<string>()
  const lostBindings = new Set<string>()
  const refusedTopics = new Set<string>()
  const subscribers = new Map<string, Set<string>>()
  const unsubscriptions: Array<{ subscriberDID: string; topicID: string }> = []
  const requests: Array<string> = []
  const openTransports = new Set<string>()
  let subscribeDelayMs = 0
  const makeHub = (transport: WireTransport['server']) => {
    const created = createHub({
      authorize: options.authorize,
      identity,
      signReply: options.signReply ?? true,
      replay: { now: () => Date.now() },
      monotonicNow: () => Date.now(),
      store: {
        ...store,
        getChain: async (request) => {
          if (options.chains === false) throw new Error('Chain storage is unavailable')
          return store.getChain(request)
        },
        fetchPending: (request) => store.fetchPending(request),
        getTopicBinding: async (request) =>
          lostBindings.has(request.topicID) ? null : store.getTopicBinding(request),
        fetchTopic: async (request) => {
          if (lostBindings.has(request.topicID)) {
            if (request.requireBound != null) throw new TopicNotBoundError()
            if (request.expectedBinding != null) throw new StaleViewError('Topic binding changed')
          }
          return store.fetchTopic(request)
        },
        subscribe: async (request) => {
          if (subscribeDelayMs > 0) await sleep(subscribeDelayMs)
          if (lostBindings.has(request.topicID) && request.requireBound != null)
            throw new TopicNotBoundError()
          const result = await store.subscribe(request)
          const members = subscribers.get(request.topicID) ?? new Set<string>()
          subscribers.set(request.topicID, members.add(request.subscriberDID))
          return result
        },
        unsubscribe: async (request) => {
          unsubscriptions.push(request)
          return store.unsubscribe(request)
        },
        publish: async (request) => {
          publicationAttempts.push(request)
          if (limitedTopics.delete(request.topicID)) throw new RateLimitedError()
          if (refusedTopics.delete(request.topicID))
            throw new InvalidStatementError('Publication refused')
          if (lostBindings.has(request.topicID) && request.chain != null)
            throw new InvalidStatementError('Topic binding mismatch')
          return store.publish(request)
        },
      },
      transport,
      purge: false,
      rateLimits: {
        perDID: { rate: 10000, burst: 10000 },
        perTopic: { rate: 10000, burst: 10000 },
      },
      now: clock,
    })
    created.server.events.on('handlerStart', ({ procedure }) => {
      requests.push(procedure)
    })
    created.server.events.on('transportAdded', ({ transportID }) => {
      openTransports.add(transportID)
    })
    created.server.events.on('transportRemoved', ({ transportID }) => {
      openTransports.delete(transportID)
    })
    return created
  }
  let hub = makeHub(first.server)
  let firstUsed = false
  cleanup.push(async () => {
    await hub.server.dispose()
    await Promise.all(transports.map((transport) => transport.dispose()))
  })
  const connect = (memberIdentity: SigningIdentity, expectation?: { hubStoreID: string }) => {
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
    let offline: PromiseWithResolvers<void> | undefined
    const raw = new HubClient({ client: newClient() })
    const registry = options.registry
    const createAdapter =
      registry == null
        ? createHubLike
        : (params: CreateAuthenticatedHubLikeParams) =>
            registry.acquire({ ...params, hubURL: 'https://hub.example' })
    const adapter = createAdapter({
      ...expectation,
      localDID: memberIdentity.id,
      runtime: createRuntime(),
      authenticatedHub: {
        identity: memberIdentity,
        getHubDID: () => identity.id,
        createTransport: async (signal) => {
          if (offline != null) {
            const gate = offline
            await raceSignal(gate.promise, signal)
          }
          signal.throwIfAborted()
          connectionCounts.set(
            memberIdentity.id,
            (connectionCounts.get(memberIdentity.id) ?? 0) + 1,
          )
          current = new DirectTransports()
          transports.push(current)
          hub.server.handle(current.server)
          return current.client
        },
      },
      backoffBaseMs: 1,
      backoffMaxMs: 1,
      backoffJitter: 0,
      ackFlushMs: options.ackFlushMs,
      pacer: { acquire: async () => {} },
    })
    cleanup.push(async () => {
      await adapter.dispose()
      await Promise.all(clients.map((client) => client.dispose()))
    })
    return {
      raw,
      adapter,
      isReceiving: () => hub.registry.isOnline(normalizeDID(memberIdentity.id)),
      disconnect: () => current.dispose(),
      goOffline: async () => {
        offline ??= Promise.withResolvers<void>()
        await current.dispose()
      },
      goOnline: async () => {
        offline?.resolve()
        offline = undefined
        await adapter.retryNow()
      },
    }
  }
  return {
    openTransport: () => {
      const current: WireTransport = new DirectTransports()
      transports.push(current)
      hub.server.handle(current.server)
      return current.client
    },
    get store() {
      return store
    },
    get identity() {
      return identity
    },
    rotateIdentity: async () => {
      await hub.dispose()
      await Promise.all(transports.map((transport) => transport.dispose()))
      identity = randomIdentity()
      const replacement: WireTransport = new DirectTransports()
      transports.push(replacement)
      hub = makeHub(replacement.server)
    },
    restart: async () => {
      await hub.dispose()
      await Promise.all(transports.map((transport) => transport.dispose()))
      const replacement: WireTransport = new DirectTransports()
      transports.push(replacement)
      hub = makeHub(replacement.server)
    },
    replaceServer: async () => {
      await hub.dispose()
      await Promise.all(transports.map((transport) => transport.dispose()))
      identity = randomIdentity()
      store = createMemoryStore()
      subscribers.clear()
      const replacement: WireTransport = new DirectTransports()
      transports.push(replacement)
      hub = makeHub(replacement.server)
    },
    connect,
    publicationAttempts,
    requests,
    openTransports,
    subscribers,
    unsubscriptions,
    delaySubscriptions: (delayMs: number) => {
      subscribeDelayMs = delayMs
    },
    connectionCounts,
    loseBinding: (topicID: string) => lostBindings.add(topicID),
    refuseNextPublication: (topicID: string) => refusedTopics.add(topicID),
    rateLimitNextPublication: (topicID: string) => limitedTopics.add(topicID),
    now: clock,
    advance: () => {
      now += 301
    },
  }
}

export type Connection = {
  raw: HubClient
  adapter: ReconnectingDeviceHub
  disconnect: () => Promise<void>
  goOffline: () => Promise<void>
  goOnline: () => Promise<void>
}

export type Wire = {
  identity: SigningIdentity
  connect: (identity: MultiKeyIdentity) => Connection
  now: () => number
  advance: () => void
}
