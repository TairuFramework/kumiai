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
import { getLogger } from '@sozai/log'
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
  type DirectedClient,
  type InboundPath,
} from './directed.js'
import { PeerDisposedError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import { adaptBusHandlers, replyCheck } from './handlers.js'
import { type HostBoundary, wrapGatherOptions } from './host-boundary.js'
import type { HubMux } from './hub-mux.js'
import { createOpenOncePath, DeliveryHold } from './open-once.js'
import type { GroupPeerParams, InternalSurface } from './peer-types.js'
import { retentionOf } from './protocol.js'
import { inboxTopic, protocolTopic } from './topic.js'

const logger = getLogger(['kumiai', 'rpc'])

type ProtocolRuntime = {
  client: BroadcastClient
  busServer: { dispose: () => Promise<void> }
  acceptor: { dispose: () => Promise<void> }
  directed: Map<string, DirectedClient<ProtocolDefinition>>
}

export type SegmentFrame = { topicID: string; payload: Uint8Array; node?: string }

export type MemberLaneContext = {
  resolve(tag: string): string
  prepare(tag: string): Promise<void>
  checkRefusal(params: { topicID: string; error: unknown }): Promise<void>
  sealingState(): Promise<{ nodeID: string; epoch: number; handle: object }>
  assertPublishing(): void
  waitForPublishing?(): Promise<void> | undefined
}

export type InstalledEpoch = { anchor: Anchor; epoch: number; generation: object }

export type EpochRuntimeParams<Protocols extends Record<string, ProtocolDefinition>> = {
  member?: MemberLaneContext
  boundary: HostBoundary
  mux: HubMux
  crypto: GroupCrypto
  localDID: string
  protocols: Protocols
  handlers: GroupPeerParams<Protocols>['handlers']
  suppress: SuppressConfig | undefined
  runtime: Runtime | undefined
  appLogRetentionSeconds: number
  installed: () => InstalledEpoch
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
  isOutdated: () => boolean
  epochSettled: () => Promise<void>
  surfaceFor: (name: string) => InternalSurface
  sealForSegment: (params: SealForSegmentParams) => Promise<SegmentFrame>
  hasInboxLane: () => boolean
  releaseInboxLane: () => void
}

type AppInboundPath = (onOpened: (payload: Uint8Array) => void) => () => void

type ReusePathParams<Path> = {
  current: Map<string, Path>
  next: Map<string, Path>
  topicID: string
  create: () => Path
}

function reusePath<Path>({ current, next, topicID, create }: ReusePathParams<Path>): Path {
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
    installed,
    sealBarrier,
    sealError,
    isDisposed,
  } = params

  const anchor = () => installed().anchor
  let isStarted = false
  let built: InstalledEpoch | undefined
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
  const deliveryHold = new DeliveryHold(isDisposed)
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
    const sealedOn = new WeakMap<Uint8Array, SegmentFrame>()
    return createBroadcastTransport({
      topicID,
      bus: {
        publish: async ({ topicID: builtFor, payload }) => {
          params.member?.assertPublishing()
          const frame = sealedOn.get(payload) ?? { topicID: builtFor, payload }
          try {
            await mux.bus.publish(frame)
          } catch (error) {
            await params.member?.checkRefusal({ topicID: frame.topicID, error })
            throw error
          }
        },
        subscribe: ({ topicID: _listenOn, onMessage }) => inbound(onMessage),
      },
      wrap: async (bytes) => {
        const sealed = await sealForSegment({ name, bytes })
        sealedOn.set(sealed.payload, sealed)
        return sealed.payload
      },
      unwrap: (payload) => openedFrames.get(payload) ?? payload,
    })
  }

  const buildEpoch = async (): Promise<void> => {
    const next = new Map<string, ProtocolRuntime>()
    const nextInboxPaths = new Map<string, InboundPath>()
    const nextAppPaths = new Map<string, AppInboundPath>()
    const constructed: Array<{ dispose: () => Promise<void> }> = []
    let nextUnrouted: { dispose: () => void } | undefined
    const target = installed()
    isStarted = true
    try {
      const selfTag = inboxTopic({
        secret: target.anchor.secret,
        epoch: target.anchor.epoch,
        memberDID: normalizeDID(localDID),
      })
      await params.member?.prepare(selfTag)
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const selfInbox = params.member?.resolve(selfTag) ?? selfTag
      const nextInboxLane = {
        topicID: selfInbox,
        path: reusePath({
          current: inboxPaths,
          next: nextInboxPaths,
          topicID: selfInbox,
          create: () =>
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
        }),
      }
      nextUnrouted = createUnroutedTagResponder({
        mux,
        localDID,
        inbound: nextInboxLane.path,
        isRegistered: (name) => Object.hasOwn(protocols, name),
        sealReply: sealDirectedReply,
      })
      for (const [name, protocol] of Object.entries(protocols)) {
        const tag = protocolTopic({
          secret: target.anchor.secret,
          epoch: target.anchor.epoch,
          protocol: name,
        })
        await params.member?.prepare(tag)
        if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
        const topicID = params.member?.resolve(tag) ?? tag
        mux.retainTopic(topicID, { retention: appLogRetentionSeconds })
        const inbound = reusePath({
          current: appPaths,
          next: nextAppPaths,
          topicID,
          create: () => createInboundPath(name, topicID),
        })
        const client = new BroadcastClient({
          transport: segmentBoundTransport({ name, topicID, inbound }),
          logger,
          waitForReplies: () => mux.waitForSubscription(topicID),
          ...(params.runtime != null ? { runtime: params.runtime } : {}),
        })
        constructed.push(client)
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
        constructed.push(busServer)
        const acceptor = createInboxAcceptor<ProtocolDefinition>({
          mux,
          localDID,
          selfInboxTopic: selfInbox,
          inbound: nextInboxLane.path,
          resolveSendTopic: (senderDID) => resolveInbox(senderDID),
          protocol: protocol as ProtocolDefinition,
          protocolName: name,
          handlers: handlers[name] as unknown as ProcedureHandlers<ProtocolDefinition>,
          wrap: crypto.wrap,
          ...(params.member == null ? {} : { seal: sealDirected }),
        })
        constructed.push(acceptor)
        next.set(name, { client, busServer, acceptor, directed: new Map() })
      }
      inboxLane = nextInboxLane
      unroutedTagResponder = nextUnrouted
    } catch (error) {
      nextUnrouted?.dispose()
      await Promise.allSettled(constructed.map((resource) => resource.dispose()))
      throw error
    }
    runtimes = next
    inboxPaths = nextInboxPaths
    appPaths = nextAppPaths
    built = target
  }

  const isOutdated = (): boolean => {
    if (!isStarted || isDisposed()) return false
    const { anchor, epoch, generation } = installed()
    return built?.anchor !== anchor || built.epoch !== epoch || built.generation !== generation
  }

  const teardownEpoch = async (): Promise<void> => {
    built = undefined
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

  const resolveInbox = (recipientDID: string): string => {
    const tag = inboxTopic({
      secret: anchor().secret,
      epoch: anchor().epoch,
      memberDID: normalizeDID(recipientDID),
    })
    return params.member?.resolve(tag) ?? tag
  }

  const publicationReady = (): Promise<void> | undefined => {
    const waiting = params.member?.waitForPublishing?.()
    if (waiting == null) {
      params.member?.assertPublishing()
      return
    }
    return waiting.then(() => {
      const recheck = params.member?.waitForPublishing?.()
      if (recheck == null) {
        params.member?.assertPublishing()
        return
      }
      return recheck.then(() => params.member?.assertPublishing())
    })
  }

  const seal = async (options: {
    tag: (at: Anchor) => string
    bytes: Uint8Array
    intent: 'ephemeral' | 'log'
  }): Promise<SegmentFrame> => {
    while (true) {
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const refused = sealError()
      if (refused != null) throw refused
      params.member?.assertPublishing()
      const barrier = sealBarrier()
      if (barrier != null) {
        await barrier
        continue
      }
      const at = anchor()
      const captured = await params.member?.sealingState()
      const tag = options.tag(at)
      await params.member?.prepare(tag)
      const afterPreparation = publicationReady()
      if (afterPreparation != null) await afterPreparation
      const topicID = params.member?.resolve(tag) ?? tag
      const payload = await crypto.wrap({
        bytes: options.bytes,
        aad: encodeAppAAD({ topicID, intent: options.intent }),
      })
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const refusedAfter = sealError()
      if (refusedAfter != null) throw refusedAfter
      const afterWrap = publicationReady()
      if (afterWrap != null) await afterWrap
      const current = await params.member?.sealingState()
      if (isDisposed()) throw new PeerDisposedError('Peer is disposed')
      const finalError = sealError()
      if (finalError != null) throw finalError
      if (
        anchor() === at &&
        sealBarrier() == null &&
        captured?.handle === current?.handle &&
        captured?.epoch === current?.epoch &&
        captured?.nodeID === current?.nodeID
      ) {
        params.member?.assertPublishing()
        assertFrameFits(payload)
        return { topicID, payload, ...(captured == null ? {} : { node: captured.nodeID }) }
      }
    }
  }

  const sealForSegment = ({
    name,
    bytes,
    intent = 'ephemeral',
  }: SealForSegmentParams): Promise<SegmentFrame> =>
    seal({
      tag: (at) => protocolTopic({ secret: at.secret, epoch: at.epoch, protocol: name }),
      bytes,
      intent,
    })

  const sealDirected = (options: {
    recipientDID: string
    bytes: Uint8Array
  }): Promise<SegmentFrame> =>
    seal({
      tag: (at) =>
        inboxTopic({
          secret: at.secret,
          epoch: at.epoch,
          memberDID: normalizeDID(options.recipientDID),
        }),
      bytes: options.bytes,
      intent: 'ephemeral',
    })

  const sealDirectedReply = (recipientDID: string, bytes: Uint8Array): Promise<SegmentFrame> =>
    sealDirected({ recipientDID, bytes })

  const surfaceFor = (name: string): InternalSurface => {
    const runtime = runtimes.get(name)
    const protocol = protocols[name]
    if (runtime == null || protocol == null) throw new Error(`Unknown protocol: ${name}`)
    return {
      dispatch: async (prc, config) => {
        const data = config?.data ?? {}
        if (retentionOf({ protocol, procedureName: prc }) === 'log') {
          const frame = await sealForSegment({
            name,
            bytes: encodeEventFrame({ prc, data }),
            intent: 'log',
          })
          params.member?.assertPublishing()
          await mux.publish({ ...frame, retain: 'log' })
          return
        }
        await runtime.client.dispatch({ prc, data })
      },
      request: (prc, config, signal) =>
        runtime.client.request({
          prc,
          prm: config?.param,
          errorThreshold: config?.errorThreshold,
          timeoutMs: config?.timeoutMs,
          signal,
          acceptReply: replyCheck({ protocol, prc }),
        }),
      gather: (prc, config, signal = config?.signal) =>
        runtime.client.gather({
          prc,
          prm: config?.param,
          quorum: config?.quorum,
          timeoutMs: config?.timeoutMs,
          onReply: config == null ? undefined : wrapGatherOptions(boundary, config).onReply,
          signal,
          acceptReply: replyCheck({ protocol, prc }),
        }),
      to: async (memberDID) => {
        const member = normalizeDID(memberDID)
        const tag = inboxTopic({
          secret: anchor().secret,
          epoch: anchor().epoch,
          memberDID: member,
        })
        await params.member?.prepare(tag)
        params.member?.assertPublishing()
        const cached = runtime.directed.get(member)
        if (cached != null && !cached.closed) return cached.client
        const lane = inboxLane
        if (lane == null) throw new Error('Peer is not started')
        const created = createDirectedClient<ProtocolDefinition>({
          mux,
          localDID,
          memberDID: member,
          sendTopicID: params.member?.resolve(tag) ?? tag,
          receiveTopicID: lane.topicID,
          inbound: lane.path,
          wrap: crypto.wrap,
          ...(params.member == null ? {} : { seal: sealDirected }),
          protocol: name,
          definition: protocol,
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
    isOutdated,
    epochSettled,
    surfaceFor,
    sealForSegment,
    hasInboxLane: () => inboxLane != null,
    releaseInboxLane: () => {
      inboxLane = undefined
    },
  }
}
