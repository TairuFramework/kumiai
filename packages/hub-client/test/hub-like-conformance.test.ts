import { createHash } from 'node:crypto'
import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  type ConformanceLogHub,
  type ConformancePublishParams,
  type ConformanceReceiveSubscription,
  testLogHubConformance,
} from '@kumiai/hub-conformance'
import type { HubProtocol, HubStore, StoredMessage } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { LogHub, MailboxHub } from '@kumiai/hub-tunnel'
import { createRuntime as createClockRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

const MAX_RETENTION = 3600
const MAX_DEPTH = 11

type HubLimits = { maxRetention: number; maxDepth: number }

const disposers: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const dispose of disposers.splice(0)) {
    await dispose()
  }
})

function storeFor(limits: HubLimits): HubStore {
  return createMemoryStore({
    maxDepth: limits.maxDepth,
    retention: { max: limits.maxRetention },
  })
}

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

type DeviceHub = LogHub & MailboxHub & { dispose: () => Promise<void> }

function hubLikeOverRelay(
  limits: HubLimits & { authenticated?: boolean; authorize?: AuthorizeHook },
): ConformanceLogHub {
  const hubIdentity = randomIdentity()
  const serverTransports: HubTransports = new DirectTransports()
  const hub = createHub({
    authorize: limits.authorize,
    transport: serverTransports.server,
    store: storeFor(limits),
    identity: hubIdentity,
    signReply: limits.authenticated === true,
    purge: false,
  })

  const identities = new Map<string, OwnIdentity>()
  const aliases = new Map<string, string>()
  const devices = new Map<string, DeviceHub>()
  const transports: Array<HubTransports> = []

  const wireTopics = new Map<string, string>()
  const readableTopics = new Map<string, string>()
  const toWireTopic = (readable: string): string => {
    let wire = wireTopics.get(readable)
    if (wire == null) {
      wire = createHash('sha256').update(readable).digest('base64url')
      wireTopics.set(readable, wire)
      readableTopics.set(wire, readable)
    }
    return wire
  }
  const fromWireTopic = (wire: string): string => readableTopics.get(wire) ?? wire

  const identityFor = (alias: string): OwnIdentity => {
    let identity = identities.get(alias)
    if (identity == null) {
      identity = randomIdentity()
      identities.set(alias, identity)
      aliases.set(identity.id, alias)
    }
    return identity
  }

  const deviceFor = (alias: string): DeviceHub => {
    const existing = devices.get(alias)
    if (existing != null) {
      return existing
    }
    const identity = identityFor(alias)
    const createTransport = () => {
      const clientTransports: HubTransports = new DirectTransports()
      transports.push(clientTransports)
      hub.server.handle(clientTransports.server)
      return clientTransports.client
    }
    const device = createHubLike({
      runtime: createClockRuntime(),
      ...(limits.authenticated === true
        ? { authenticatedHub: { identity, getHubDID: () => hubIdentity.id, createTransport } }
        : {
            createClient: () =>
              new Client<HubProtocol>({
                transport: createTransport(),
                identity,
                serverID: hubIdentity.id,
              }),
          }),
      localDID: identity.id,
      ackFlushMs: 10,
      ackFlushMax: 1,
    })
    devices.set(alias, device)
    return device
  }

  let tail: Promise<unknown> = Promise.resolve()
  function chain<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = tail.then(operation, operation)
    tail = next.catch(() => {})
    return next
  }

  const asPublished = (message: StoredMessage): StoredMessage => {
    const senderDID = aliases.get(message.senderDID)
    return {
      ...message,
      topicID: fromWireTopic(message.topicID),
      ...(senderDID != null ? { senderDID } : {}),
    }
  }

  const receive = (alias: string): ConformanceReceiveSubscription => {
    const device = deviceFor(alias)
    const subscription = device.receive({ subscriberDID: identityFor(alias).id })
    const iterator = subscription[Symbol.asyncIterator]()
    return {
      [Symbol.asyncIterator]: () => ({
        next: async (): Promise<IteratorResult<StoredMessage>> => {
          const result = await iterator.next()
          return result.done === true ? result : { value: asPublished(result.value), done: false }
        },
      }),
      return: () => subscription.return?.(),
      ack: (sequenceID) => subscription.ack?.(sequenceID),
    }
  }

  disposers.push(async () => {
    for (const device of devices.values()) {
      await device.dispose()
    }
    for (const clientTransports of transports) {
      await clientTransports.dispose().catch(() => {})
    }
    await serverTransports.dispose().catch(() => {})
  })

  return {
    info: async () => {
      const info = deviceFor('did:key:alice').info
      if (info == null) throw new Error('Hub info is unsupported')
      return await info()
    },
    subscribe: ({ subscriberDID: alias, topicID, ...options }) =>
      chain(() =>
        Promise.resolve(
          deviceFor(alias).subscribe({
            subscriberDID: identityFor(alias).id,
            topicID: toWireTopic(topicID),
            ...options,
          }),
        ),
      ),
    unsubscribe: ({ subscriberDID: alias, topicID }) =>
      chain(() =>
        Promise.resolve(
          deviceFor(alias).unsubscribe?.({
            subscriberDID: identityFor(alias).id,
            topicID: toWireTopic(topicID),
          }),
        ),
      ),
    receive: ({ subscriberDID }) => receive(subscriberDID),
    publish: (params: ConformancePublishParams) =>
      chain(() =>
        deviceFor(params.senderDID).publish({
          senderDID: identityFor(params.senderDID).id,
          topicID: toWireTopic(params.topicID),
          payload: params.payload,
          node: params.node,
          proof: params.proof,
          transition: params.transition,
          ...(params.retain != null ? { retain: params.retain } : {}),
          ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
          ...(params.publishID != null ? { publishID: params.publishID } : {}),
        }),
      ),
    fetchTopic: (params) =>
      chain(async () => {
        const result = await deviceFor(params.subscriberDID).fetchTopic({
          subscriberDID: identityFor(params.subscriberDID).id,
          topicID: toWireTopic(params.topicID),
          proof: params.proof,
          node: params.node,
          liveHead: params.liveHead,
          bound: params.bound,
          requireBound: params.requireBound,
          ...(params.after != null ? { after: params.after } : {}),
          ...(params.limit != null ? { limit: params.limit } : {}),
        })
        return { ...result, messages: result.messages.map(asPublished) }
      }),
  }
}

testLogHubConformance({
  supportsInfo: true,
  createHub: (limits) => hubLikeOverRelay({ ...limits, authorize: () => true }),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  label: 'hub-like over a relay',
})

describe('hub-like over a relay', () => {
  test('a fetched log frame names the position it was served at', async () => {
    const hub = hubLikeOverRelay({
      authorize: () => true,
      maxRetention: MAX_RETENTION,
      maxDepth: MAX_DEPTH,
    })
    const reader = 'did:key:reader'
    const writer = 'did:key:writer'
    const topicID = 'topic:fetched-log-position'

    await hub.subscribe({ subscriberDID: reader, topicID })
    const first = await hub.publish({
      senderDID: writer,
      topicID,
      payload: new Uint8Array([1]),
      retain: 'log',
    })
    const second = await hub.publish({
      senderDID: writer,
      topicID,
      payload: new Uint8Array([2]),
      retain: 'log',
    })

    const result = await hub.fetchTopic({ subscriberDID: reader, topicID })
    expect(result.messages.map((message) => message.logPosition)).toEqual([
      first.sequenceID,
      second.sequenceID,
    ])
  })
})

testLogHubConformance({
  supportsInfo: true,
  createHub: (limits) =>
    hubLikeOverRelay({ ...limits, authenticated: true, authorize: () => true }),
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  label: 'authenticated hub-like over a relay',
})
