import type { Client } from '@enkaku/client'
import type { ProtocolDefinition } from '@enkaku/protocol'
import type { ProcedureHandlers } from '@enkaku/server'
import { normalizeDID } from '@kokuin/token'
import {
  BroadcastClient,
  createBroadcastResponder,
  createBroadcastTransport,
  encodeEventFrame,
  type SuppressConfig,
} from '@kumiai/broadcast'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { Runtime } from '@sozai/runtime'

import type { Anchor } from './anchor.js'
import { decodeAppAAD, encodeAppAAD } from './app-aad.js'
import type { AppLane } from './app-lane.js'
import { type GroupCrypto, type GroupUnwrapResult, isFrameAhead } from './crypto.js'
import {
  createDirectedClient,
  createInboxAcceptor,
  createInboxPath,
  createUnroutedTagResponder,
  type InboundPath,
} from './directed.js'
import { PeerDisposedError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import { adaptBusHandlers } from './handlers.js'
import { type HostBoundary, wrapGatherOptions } from './host-boundary.js'
import type { HubMux } from './hub-mux.js'
import { createOpenOncePath, DeliveryHold } from './open-once.js'
import type { GroupPeerParams, InternalSurface } from './peer-types.js'
import { retentionOf } from './protocol.js'
import { inboxTopic, protocolTopic } from './topic.js'

type ProtocolRuntime = {
  client: BroadcastClient
  busServer: { dispose: () => Promise<void> }
  acceptor: { dispose: () => Promise<void> }
  directed: Map<string, { client: Client<ProtocolDefinition>; dispose: () => Promise<void> }>
}

export type SegmentFrame = { topicID: string; payload: Uint8Array }

export type EpochRuntimeParams<Protocols extends Record<string, ProtocolDefinition>> = {
  boundary: HostBoundary
  mux: HubMux
  crypto: GroupCrypto
  localDID: string
  protocols: Protocols
  handlers: GroupPeerParams<Protocols>['handlers']
  suppress: SuppressConfig | undefined
  runtime: Runtime | undefined
  appLogRetentionSeconds: number
  anchor: () => Anchor
  sealBarrier: () => Promise<void> | undefined
  sealError: () => Error | undefined
  isDisposed: () => boolean
  note: AppLane['note']
  requestAppPull: () => Promise<void>
}

export type SealForSegmentParams = {
  name: string
  bytes: Uint8Array
  intent?: 'ephemeral' | 'log'
}

export type EpochRuntime = {
  buildEpoch: () => Promise<void>
  teardownEpoch: () => Promise<void>
  rebuildEpoch: () => Promise<void>
  epochSettled: () => Promise<void>
  surfaceFor: (name: string) => InternalSurface
  sealForSegment: (params: SealForSegmentParams) => Promise<SegmentFrame>
  hasInboxLane: () => boolean
  releaseInboxLane: () => void
}

type AppInboundPath = (onOpened: (payload: Uint8Array) => void) => () => void

function reusePath<Path>(
  current: Map<string, Path>,
  next: Map<string, Path>,
  topicID: string,
  create: () => Path,
): Path {
  const path = current.get(topicID) ?? create()
  next.set(topicID, path)
  return path
}

export function createEpochRuntime<Protocols extends Record<string, ProtocolDefinition>>(
  params: EpochRuntimeParams<Protocols>,
): EpochRuntime {
  const {
    boundary,
    mux,
    crypto,
    localDID,
    protocols,
    handlers,
    suppress,
    appLogRetentionSeconds,
    anchor,
    sealBarrier,
    sealError,
    isDisposed,
  } = params

  let runtimes = new Map<string, ProtocolRuntime>()
  let ingressTail: Promise<void> = Promise.resolve()
  const ingress = (task: () => Promise<void>): Promise<void> => {
    const op = ingressTail.then(async () => {
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      await task()
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
    })
    ingressTail = op.catch(() => {})
    return op
  }

  let inboxLane: { topicID: string; path: InboundPath } | undefined
  const deliveryHold = new DeliveryHold()
  let inboxPaths = new Map<string, InboundPath>()
  let appPaths = new Map<string, AppInboundPath>()

  let unroutedTagResponder: { dispose: () => void } | undefined

  const openedFrames = new WeakMap<Uint8Array, GroupUnwrapResult>()

  const retainOnFailure = (_message: StoredMessage, error: unknown): boolean =>
    isDisposed() || isFrameAhead(error)

  const createInboundPath = (name: string, topicID: string) => {
    return createOpenOncePath<Uint8Array>({
      mux,
      topicID,
      ingress,
      unwrap: (b) => {
        const hinted = crypto.frameAAD(b)
        const decoded = hinted == null ? null : decodeAppAAD(hinted)
        const intent = decoded?.topicID === topicID ? decoded.intent : 'ephemeral'
        return crypto.unwrap({ bytes: b, expectedAAD: encodeAppAAD({ topicID, intent }) })
      },
      retainOnFailure,
      hold: deliveryHold,
      project: (_message, opened) => {
        const { payload, senderDID } = opened
        if (typeof senderDID !== 'string' || senderDID === '') {
          return undefined
        }
        openedFrames.set(payload, { ...opened, senderDID: normalizeDID(senderDID) })
        return payload
      },
      note: (message, failure) => params.note({ name, topicID, message, failure }),
      wakeup: async (message) => {
        if (crypto.pending == null) return false
        const aad = crypto.frameAAD(message.payload)
        if (aad == null || decodeAppAAD(aad)?.intent !== 'log') return false
        await params.requestAppPull()
        return true
      },
    })
  }

  type SegmentBoundTransportParams = {
    name: string
    topicID: string
    inbound: (onOpened: (payload: Uint8Array) => void) => () => void
  }

  const segmentBoundTransport = ({ name, topicID, inbound }: SegmentBoundTransportParams) => {
    const sealedOn = new WeakMap<Uint8Array, string>()
    return createBroadcastTransport({
      topicID,
      bus: {
        publish: async ({ topicID: builtFor, payload }) => {
          await mux.bus.publish({ topicID: sealedOn.get(payload) ?? builtFor, payload })
        },
        subscribe: ({ topicID: _listenOn, onMessage }) => inbound(onMessage),
      },
      wrap: async (bytes) => {
        const sealed = await sealForSegment({ name, bytes })
        sealedOn.set(sealed.payload, sealed.topicID)
        return sealed.payload
      },
      unwrap: (payload) => openedFrames.get(payload) ?? payload,
    })
  }

  const buildEpoch = async (): Promise<void> => {
    const next = new Map<string, ProtocolRuntime>()
    const nextInboxPaths = new Map<string, InboundPath>()
    const nextAppPaths = new Map<string, AppInboundPath>()
    const selfInbox = inboxTopic({
      secret: anchor().secret,
      epoch: anchor().epoch,
      memberDID: localDID,
    })
    inboxLane = {
      topicID: selfInbox,
      path: reusePath(inboxPaths, nextInboxPaths, selfInbox, () =>
        createInboxPath({
          mux,
          topicID: selfInbox,
          ingress,
          unwrap: (b) =>
            crypto.unwrap({
              bytes: b,
              expectedAAD: encodeAppAAD({ topicID: selfInbox, intent: 'ephemeral' }),
            }),
          retainOnFailure,
          hold: deliveryHold,
        }),
      ),
    }
    unroutedTagResponder = createUnroutedTagResponder({
      mux,
      localDID,
      inbound: inboxLane.path,
      isRegistered: (name) => Object.hasOwn(protocols, name),
      sealReply: sealDirectedReply,
    })
    for (const [name, protocol] of Object.entries(protocols)) {
      const topicID = protocolTopic({
        secret: anchor().secret,
        epoch: anchor().epoch,
        protocol: name,
      })
      mux.retainTopic(topicID, { retention: appLogRetentionSeconds })
      const inbound = reusePath(appPaths, nextAppPaths, topicID, () =>
        createInboundPath(name, topicID),
      )
      const client = new BroadcastClient({
        transport: segmentBoundTransport({ name, topicID, inbound }),
        ...(params.runtime != null ? { runtime: params.runtime } : {}),
      })
      const { events, requestHandlers } = adaptBusHandlers({
        protocol,
        handlers: handlers[name] as Record<string, unknown>,
        suppress,
      })
      const busServer = createBroadcastResponder({
        transport: segmentBoundTransport({ name, topicID, inbound }),
        from: localDID,
        requestHandlers,
        events,
      })
      const acceptor = createInboxAcceptor<ProtocolDefinition>({
        mux,
        localDID,
        selfInboxTopic: selfInbox,
        inbound: inboxLane.path,
        resolveSendTopic: (senderDID) =>
          inboxTopic({ secret: anchor().secret, epoch: anchor().epoch, memberDID: senderDID }),
        protocol: protocol as ProtocolDefinition,
        protocolName: name,
        handlers: handlers[name] as unknown as ProcedureHandlers<ProtocolDefinition>,
        wrap: crypto.wrap,
      })
      next.set(name, { client, busServer, acceptor, directed: new Map() })
    }
    runtimes = next
    inboxPaths = nextInboxPaths
    appPaths = nextAppPaths
  }

  const teardownEpoch = async (): Promise<void> => {
    const disposals: Array<Promise<unknown>> = []
    unroutedTagResponder?.dispose()
    unroutedTagResponder = undefined
    for (const runtime of runtimes.values()) {
      for (const directed of runtime.directed.values()) disposals.push(directed.dispose())
      runtime.directed.clear()
      disposals.push(runtime.busServer.dispose())
      disposals.push(runtime.acceptor.dispose())
      disposals.push(runtime.client.dispose())
    }
    runtimes = new Map()
    const results = await Promise.allSettled(disposals)
    const reasons = results.flatMap((r) => (r.status === 'rejected' ? [r.reason] : []))
    if (reasons.length > 0) {
      throw new AggregateError(reasons, 'Group epoch teardown failed')
    }
  }

  const sealForSegment = async ({
    name,
    bytes,
    intent = 'ephemeral',
  }: SealForSegmentParams): Promise<SegmentFrame> => {
    while (true) {
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const refused = sealError()
      if (refused != null) throw refused
      const barrier = sealBarrier()
      if (barrier != null) {
        await barrier
        continue
      }
      const at = anchor()
      const topicID = protocolTopic({ secret: at.secret, epoch: at.epoch, protocol: name })
      const payload = await crypto.wrap({ bytes, aad: encodeAppAAD({ topicID, intent }) })
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const refusedAfter = sealError()
      if (refusedAfter != null) throw refusedAfter
      if (anchor() === at && sealBarrier() == null) {
        assertFrameFits(payload)
        return { topicID, payload }
      }
    }
  }

  const sealDirectedReply = async (
    recipientDID: string,
    tagged: Uint8Array,
  ): Promise<SegmentFrame> => {
    while (true) {
      const at = anchor()
      const topicID = inboxTopic({ secret: at.secret, epoch: at.epoch, memberDID: recipientDID })
      const payload = await crypto.wrap({
        bytes: tagged,
        aad: encodeAppAAD({ topicID, intent: 'ephemeral' }),
      })
      if (anchor() === at) return { topicID, payload }
    }
  }

  const surfaceFor = (name: string): InternalSurface => {
    const runtime = runtimes.get(name)
    if (runtime == null) throw new Error(`Unknown protocol: ${name}`)
    return {
      dispatch: async (prc, config) => {
        const data = config?.data ?? {}
        const protocol = protocols[name]
        if (protocol === undefined) throw new Error(`Unknown protocol: ${name}`)
        if (retentionOf({ protocol, procedureName: prc }) === 'log') {
          const { topicID, payload } = await sealForSegment({
            name,
            bytes: encodeEventFrame({ prc, data }),
            intent: 'log',
          })
          await mux.publish({ topicID, payload, retain: 'log' })
          return
        }
        await runtime.client.dispatch({ prc, data })
      },
      request: (prc, config) =>
        runtime.client.request({
          prc,
          prm: config?.param,
          errorThreshold: config?.errorThreshold,
          timeoutMs: config?.timeoutMs,
        }),
      gather: (prc, config) =>
        runtime.client.gather({
          prc,
          prm: config?.param,
          quorum: config?.quorum,
          timeoutMs: config?.timeoutMs,
          onReply: config == null ? undefined : wrapGatherOptions(boundary, config).onReply,
          signal: config?.signal,
        }),
      to: async (memberDID) => {
        const member = normalizeDID(memberDID)
        const cached = runtime.directed.get(member)
        if (cached != null) return cached.client
        const lane = inboxLane
        if (lane == null) throw new Error('Peer is not started')
        const created = createDirectedClient<ProtocolDefinition>({
          mux,
          localDID,
          memberDID: member,
          sendTopicID: inboxTopic({
            secret: anchor().secret,
            epoch: anchor().epoch,
            memberDID: member,
          }),
          receiveTopicID: lane.topicID,
          inbound: lane.path,
          wrap: crypto.wrap,
          protocol: name,
          ...(params.runtime != null ? { runtime: params.runtime } : {}),
        })
        runtime.directed.set(member, created)
        return created.client
      },
    }
  }

  const rebuilding = new Set<Promise<void>>()

  const epochSettled = async (): Promise<void> => {
    while (rebuilding.size > 0) await Promise.allSettled(rebuilding)
  }

  const rebuildEpoch = (): Promise<void> => {
    const run = rebuildOnce().finally(() => rebuilding.delete(run))
    rebuilding.add(run)
    return run
  }

  const rebuildOnce = async (): Promise<void> => {
    if (isDisposed()) return
    deliveryHold.hold()
    try {
      let failure: { error: unknown } | undefined
      try {
        await teardownEpoch()
      } catch (error) {
        failure = { error }
      }
      if (isDisposed()) return
      await buildEpoch()
      if (failure != null) throw failure.error
    } finally {
      deliveryHold.release()
    }
  }

  return {
    buildEpoch,
    teardownEpoch,
    rebuildEpoch,
    epochSettled,
    surfaceFor,
    sealForSegment,
    hasInboxLane: () => inboxLane != null,
    releaseInboxLane: () => {
      inboxLane = undefined
    },
  }
}
