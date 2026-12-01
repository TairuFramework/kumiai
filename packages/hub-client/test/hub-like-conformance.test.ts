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
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { LogHub, MailboxHub } from '@kumiai/hub-tunnel'
import { createRuntime as createClockRuntime } from '@sozai/runtime'
import { afterEach, describe, expect, test } from 'vitest'

import { createHubLike } from '../src/hub-like.js'

// The limits the hub is built with, and the ones the suite is told about.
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

/**
 * Present the real-hub client adapter as the single hub the suite drives.
 *
 * Two seams are adapted, both structural rather than behavioural:
 *
 * - One adapter is bound to ONE device identity, while the suite names two members.
 *   Each name gets its own adapter over its own client to the shared relay.
 * - The relay derives every caller from the signed `iss`, so a name the suite passes
 *   is an alias for a real DID. Delivered frames are mapped back so a clause reads
 *   the sender it published under; an unknown DID passes through untouched, so a
 *   dropped `senderDID` still fails instead of resolving to a member.
 *
 * Calls are chained because the suite fires a subscribe without awaiting it and then
 * publishes — over the wire each is its own awaited request, and a publish reaching
 * the relay first would find no subscriber to deliver to.
 */
function hubLikeOverRelay(limits: HubLimits): ConformanceLogHub {
  const hubIdentity = randomIdentity()
  const serverTransports: HubTransports = new DirectTransports()
  const hub = createHub({
    transport: serverTransports.server,
    store: storeFor(limits),
    identity: hubIdentity,
    // No scheduled purge: nothing here ages out, and the interval outlives the test.
    purge: false,
  })

  const identities = new Map<string, OwnIdentity>()
  const aliases = new Map<string, string>()
  const devices = new Map<string, DeviceHub>()
  const transports: Array<HubTransports> = []

  // A third structural seam (0.8): the relay pins `topicID` to `^[A-Za-z0-9_-]{43}$`
  // (base64url of 32 bytes) at the wire, while the store-direct suite names topics
  // readably (`topic:log-hub-conformance`). Like the DID seam above, a readable topic
  // is an alias for a real wire topic — mint a stable 43-char base64url id per readable
  // name on the way out and map delivered/fetched frames back, so clauses that assert on
  // `topicID` read the name they published under.
  const wireTopics = new Map<string, string>()
  const readableTopics = new Map<string, string>()
  const toWireTopic = (readable: string): string => {
    let wire = wireTopics.get(readable)
    if (wire == null) {
      wire = createHash('sha256').update(readable).digest('base64url') // 32 bytes -> 43 chars
      wireTopics.set(readable, wire)
      readableTopics.set(wire, readable)
    }
    return wire
  }
  const fromWireTopic = (wire: string): string => readableTopics.get(wire) ?? wire

  // The suite's members are known only by the DIDs it passes in, so an alias is bound
  // to a fresh identity the first time it is seen.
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
    const device = createHubLike({
      runtime: createClockRuntime(),
      createClient: () => {
        const clientTransports: HubTransports = new DirectTransports()
        transports.push(clientTransports)
        hub.server.handle(clientTransports.server)
        return new Client<HubProtocol>({
          transport: clientTransports.client,
          identity,
          serverID: hubIdentity.id,
        })
      },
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
        // Spread, not flattened: an absent `expectedHead` is an unconditional publish
        // and a null one is the empty-topic sentinel.
        deviceFor(params.senderDID).publish({
          senderDID: identityFor(params.senderDID).id,
          topicID: toWireTopic(params.topicID),
          payload: params.payload,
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
          ...(params.after != null ? { after: params.after } : {}),
          ...(params.limit != null ? { limit: params.limit } : {}),
        })
        return { ...result, messages: result.messages.map(asPublished) }
      }),
  }
}

testLogHubConformance({
  createHub: hubLikeOverRelay,
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
  label: 'hub-like over a relay',
})

// The suite pins the position on a PUSHED frame, which is the only one the wire can
// carry it on: the fetch reply has no such field, so the served frames name their own
// log position or nothing does — and a reader that fell back to the pushed frame's
// sequence would be reading the delivery queue instead.
describe('hub-like over a relay', () => {
  test('a fetched log frame names the position it was served at', async () => {
    const hub = hubLikeOverRelay({ maxRetention: MAX_RETENTION, maxDepth: MAX_DEPTH })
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
