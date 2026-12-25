import { Transport, type TransportType } from '@enkaku/transport'
import {
  type ChainNodeStatus,
  HubErrors,
  type HubProtocol,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import { AbortInterruption, raceSignal, TimeoutInterruption } from '@sozai/async'
import type { EventEmitter } from '@sozai/event'
import type { Now } from '@sozai/runtime'
import type { FromSchema } from '@sozai/schema'

import { guardCallback } from './callbacks.js'
import {
  BackpressureError,
  FrameDecodeError,
  HubReconnectingError,
  SessionNotEstablishedError,
} from './errors.js'
import type { ObservabilityEventListener } from './events.js'
import { decodeFrame, encodeFrame, type HubFrame } from './frame.js'

export type HubReceiveSubscription = AsyncIterable<StoredMessage> & {
  return?: () => void
  ack?: (sequenceID: string) => void | Promise<void>
}

export type HubReceiveOptions = {
  topicID?: string
}

export type MailboxHubEvent =
  | { type: 'reconnecting' }
  | { type: 'connected' }
  | { type: 'disconnected' }
  | { type: 'subscriptionFailed'; topicID: string; error: unknown }

export type MailboxHubEvents = EventEmitter<{ status: MailboxHubEvent }>

export type MailboxPublishParams = {
  senderDID: string
  topicID: string
  payload: Uint8Array
}

export type HubProofFactory = () => Promise<string>

export type HubPublishTransition = {
  rotation: Uint8Array
  handover: Uint8Array | null
  delegation: Uint8Array | null
}

export type HubPublishParams = MailboxPublishParams & {
  node?: string
  retain?: 'log' | 'mailbox'
  expectedHead?: string | null
  publishID?: string
  transition?: HubPublishTransition
  proof?: HubProofFactory
}

export type HubSubscribeOptions = {
  ownerSignal?: AbortSignal
  requireBound?: string
  retention?: number
  proof?: HubProofFactory
}

export type HubFetchTopicParams = {
  requireBound?: string
  node?: string
  subscriberDID: string
  topicID: string
  after?: string
  limit?: number
  proof?: HubProofFactory
  liveHead?: true
  bound?: true
}

export type HubFetchTopicResult = {
  messages: Array<StoredMessage>
  head: string | null
  oldest: string | null
  gap: boolean
}

export type HubBaseSubscribeParams = {
  subscriberDID: string
  topicID: string
} & HubSubscribeOptions

export type HubBaseUnsubscribeParams = {
  ownerSignal?: AbortSignal
  subscriberDID: string
  topicID: string
}

export type HubBaseReceiveParams = {
  subscriberDID: string
} & HubReceiveOptions

export type HubConnectionGate = {
  expectedStoreID: string
  ready(): Promise<void>
  drained(): Promise<void>
}

export type HubBase = {
  connectionGate?: HubConnectionGate
  info?: () => Promise<{ storeID: string }>
  subscribe: (params: HubBaseSubscribeParams) => Promise<void> | void
  unsubscribe?: (params: HubBaseUnsubscribeParams) => Promise<void> | void
  receive: (params: HubBaseReceiveParams) => HubReceiveSubscription
  readonly events?: MailboxHubEvents
}

export type MailboxHub = HubBase & {
  readonly publishSignal?: AbortSignal | undefined
  publish: (params: MailboxPublishParams) => Promise<{ sequenceID: string }>
}

export type HubChainRegisterParams = Omit<
  FromSchema<HubProtocol['hub/v1/chain/register']['param']>,
  'genesisKey' | 'genesis'
> & {
  genesisKey: Uint8Array
  genesis: Uint8Array
}

export type HubChainRegisterResult = FromSchema<HubProtocol['hub/v1/chain/register']['result']>

export type HubChainBindParams = FromSchema<HubProtocol['hub/v1/chain/bind']['param']>

export type HubChainBindResult = FromSchema<HubProtocol['hub/v1/chain/bind']['result']>

export type HubChainProveParams = Omit<
  FromSchema<HubProtocol['hub/v1/chain/prove']['param']>,
  'proof'
> & {
  proof: Uint8Array
}

export type HubChainProveResult = FromSchema<HubProtocol['hub/v1/chain/prove']['result']>

export type HubChainInfoParams = FromSchema<HubProtocol['hub/v1/chain/info']['param']>

export type HubChainInfo = {
  genesis: Uint8Array
  controllerKey: Uint8Array | null
  controllerSeq: number
  controllerIndex: number
  handovers: Array<Uint8Array>
  nodes?: Array<ChainNodeStatus>
}

export type HubChainControlParams = Omit<
  FromSchema<HubProtocol['hub/v1/chain/control']['param']>,
  'statement'
> & {
  statement: Uint8Array
}

export type HubChainControlResult = FromSchema<HubProtocol['hub/v1/chain/control']['result']>

export type HubChainCapability = {
  audience: string
  register: (params: HubChainRegisterParams) => Promise<HubChainRegisterResult>
  bind: (params: HubChainBindParams) => Promise<HubChainBindResult>
  prove: (params: HubChainProveParams) => Promise<HubChainProveResult>
  info: (params: HubChainInfoParams) => Promise<HubChainInfo>
  control: (params: HubChainControlParams) => Promise<HubChainControlResult>
}

export type LogHub = HubBase & {
  publish: (params: HubPublishParams) => Promise<{ sequenceID: string }>
  fetchTopic: (params: HubFetchTopicParams) => Promise<HubFetchTopicResult>
  chain?: HubChainCapability
}

export type HubTunnelSessionID = string | { auto: true }

export type HubTunnelTransportParams = {
  hub: MailboxHub
  sessionID: HubTunnelSessionID
  localDID: string
  sendTopicID: string
  receiveTopicID: string
  inboxCapacity?: number
  monotonicNow?: Now
  idleTimeoutMs?: number
  reconnectTimeoutMs?: number
  signal?: AbortSignal
  onEvent?: ObservabilityEventListener
  onSessionEnd?: () => void
}

const DEFAULT_INBOX_CAPACITY = 1024

function isRefusedTopic(error: unknown): boolean {
  return HubErrors.isDirect(error, 'TOPIC_DENIED', 'RETENTION_EXCEEDED')
}

export function createHubTunnelTransport<R, W>(
  params: HubTunnelTransportParams,
): TransportType<R, W> {
  const {
    hub,
    monotonicNow = () => performance.now(),
    sessionID,
    localDID,
    sendTopicID,
    receiveTopicID,
    signal,
    idleTimeoutMs,
    reconnectTimeoutMs,
  } = params
  const onEvent = guardCallback({ name: 'onEvent', callback: params.onEvent })
  const onSessionEnd = guardCallback({ name: 'onSessionEnd', callback: params.onSessionEnd })
  const preAborted = signal?.aborted === true
  const inboxCapacity = params.inboxCapacity ?? DEFAULT_INBOX_CAPACITY

  let lockedSessionID: string | null = typeof sessionID === 'string' ? sessionID : null

  let outboundSeq = 0
  let expectedSeq = 0
  let refusal: { error: unknown } | undefined
  const subscribed = (async () => {
    try {
      await hub.subscribe({ subscriberDID: localDID, topicID: receiveTopicID })
    } catch (error) {
      if (isRefusedTopic(error)) refusal = { error }
    }
  })()
  const subscription = hub.receive({ subscriberDID: localDID, topicID: receiveTopicID })
  const iterator = subscription[Symbol.asyncIterator]()

  let abortHandler: (() => void) | undefined
  let torndown = false
  const lifetime = new AbortController()
  let refused = false
  const sessionEndWait = new AbortController()
  let readableController: ReadableStreamDefaultController<R> | undefined
  let lastActivity = monotonicNow()
  let idleTimer: ReturnType<typeof setTimeout> | undefined
  let reconnectTimer: ReturnType<typeof setTimeout> | undefined
  let unsubscribeEvents: (() => void) | undefined

  const clearIdleTimer = (): void => {
    if (idleTimer != null) {
      clearTimeout(idleTimer)
      idleTimer = undefined
    }
  }

  const clearReconnectTimer = (): void => {
    if (reconnectTimer != null) {
      clearTimeout(reconnectTimer)
      reconnectTimer = undefined
    }
  }

  const sendSessionEnd = async (): Promise<void> => {
    const { publishSignal } = hub
    if (lockedSessionID == null || publishSignal?.aborted) return
    const frame: HubFrame = {
      v: 1,
      sessionID: lockedSessionID,
      kind: 'session-end',
      seq: outboundSeq,
    }
    const publish = () =>
      hub.publish({
        senderDID: localDID,
        topicID: sendTopicID,
        payload: encodeFrame(frame),
      })
    if (preAborted || hub.events == null) {
      await publish()
      return
    }

    const connected = Promise.withResolvers<boolean>()
    const limit = reconnectTimeoutMs ?? idleTimeoutMs ?? 30_000
    let expired = false
    let unsubscribe: (() => void) | undefined
    const cleanup = () => {
      publishSignal?.removeEventListener('abort', expire)
      sessionEndWait.signal.removeEventListener('abort', expire)
      clearTimeout(timer)
      const off = unsubscribe
      unsubscribe = undefined
      try {
        off?.()
      } catch {}
    }
    const expire = () => {
      expired = true
      cleanup()
      connected.resolve(false)
    }
    const timer = setTimeout(expire, limit)
    publishSignal?.addEventListener('abort', expire, { once: true })
    sessionEndWait.signal.addEventListener('abort', expire, { once: true })
    try {
      unsubscribe = hub.events.on('status', (event) => {
        if (event.type === 'connected') connected.resolve(true)
      })
      try {
        await publish()
        return
      } catch {
        if (!(await connected.promise) || expired) return
      }
    } finally {
      cleanup()
    }
    await publish()
  }

  const releaseResources = (error?: unknown): void => {
    if (torndown) return
    torndown = true
    lifetime.abort(error ?? new Error('Hub tunnel transport torn down'))
    clearIdleTimer()
    clearReconnectTimer()
    if (unsubscribeEvents != null) {
      try {
        unsubscribeEvents()
      } catch {}
      unsubscribeEvents = undefined
    }
    if (abortHandler != null && signal != null) {
      signal.removeEventListener('abort', abortHandler)
      abortHandler = undefined
    }
    void subscribed
      .then(() => hub.unsubscribe?.({ subscriberDID: localDID, topicID: receiveTopicID }))
      .catch(() => {})
    try {
      const closed = subscription.return != null ? subscription.return() : iterator.return?.()
      void Promise.resolve(closed).catch(() => {})
    } catch {}
  }

  const teardown = (error?: unknown): void => {
    if (torndown) return
    releaseResources(error)
    void sendSessionEnd().catch(() => {})
    if (error !== undefined && readableController != null) {
      try {
        readableController.error(error)
      } catch {}
    }
  }

  const refuse = (error: unknown): void => {
    if (torndown) return
    refused = true
    teardown(error)
  }

  const scheduleIdleTimer = (): void => {
    if (idleTimeoutMs == null || torndown) return
    clearIdleTimer()
    const elapsed = monotonicNow() - lastActivity
    const remaining = idleTimeoutMs - elapsed
    const delay = Math.max(remaining, 0)
    idleTimer = setTimeout(() => {
      idleTimer = undefined
      if (torndown) return
      const sinceActivity = monotonicNow() - lastActivity
      if (sinceActivity >= idleTimeoutMs) {
        teardown(new TimeoutInterruption({ message: 'idle timeout' }))
      } else {
        scheduleIdleTimer()
      }
    }, delay)
  }

  const markActivity = (): void => {
    lastActivity = monotonicNow()
  }

  const ackHandled = (sequenceID: string): void => {
    try {
      void Promise.resolve(subscription.ack?.(sequenceID)).catch(() => {})
    } catch {}
  }

  const readable = new ReadableStream<R>(
    {
      start(controller) {
        readableController = controller
        if (signal?.aborted === true) {
          teardown(new AbortInterruption({ cause: signal.reason }))
          return
        }
        scheduleIdleTimer()
        void (async () => {
          while (true) {
            let result: IteratorResult<StoredMessage>
            try {
              result = await iterator.next()
            } catch (error) {
              if (!torndown) {
                releaseResources()
                controller.error(error)
              }
              return
            }
            if (torndown) return
            if (result.done) {
              releaseResources()
              controller.close()
              return
            }
            const message = result.value
            let handled = true
            try {
              if (message.topicID !== receiveTopicID) {
                onEvent?.({ type: 'frame-dropped', reason: 'topic-mismatch' })
                continue
              }
              let frame: HubFrame
              try {
                frame = decodeFrame(message.payload)
              } catch (error) {
                if (error instanceof FrameDecodeError) continue
                handled = false
                teardown(error)
                return
              }
              if (lockedSessionID == null) {
                lockedSessionID = frame.sessionID
              } else if (frame.sessionID !== lockedSessionID) {
                onEvent?.({
                  type: 'frame-dropped',
                  reason: frame.kind === 'session-end' ? 'stale-session-end' : 'session-mismatch',
                })
                continue
              }
              if (frame.kind === 'session-end') {
                ackHandled(message.sequenceID)
                try {
                  controller.close()
                } catch {}
                releaseResources()
                handled = false
                onSessionEnd?.()
                return
              }
              if (frame.kind !== 'message') {
                continue
              }
              if (frame.seq < expectedSeq) {
                onEvent?.({ type: 'frame-dropped', reason: 'dedup' })
                continue
              }
              const desired = controller.desiredSize
              if (desired != null && desired <= 0) {
                const err = new BackpressureError(
                  `Hub tunnel inbox overflow: capacity=${inboxCapacity} session=${lockedSessionID}`,
                )
                handled = false
                teardown(err)
                return
              }
              expectedSeq = frame.seq + 1
              markActivity()
              controller.enqueue(frame.body as R)
            } finally {
              if (handled) {
                ackHandled(message.sequenceID)
              }
            }
          }
        })()
      },
      cancel() {
        teardown()
      },
    },
    new CountQueuingStrategy({ highWaterMark: inboxCapacity }),
  )

  const writable = new WritableStream<W>({
    async write(value) {
      if (torndown) {
        throw new Error('Hub tunnel transport torn down')
      }
      if (lockedSessionID == null) {
        throw new SessionNotEstablishedError(
          'hub-tunnel: cannot send before session is established',
        )
      }
      await raceSignal(subscribed, lifetime.signal).catch(() => {})
      if (torndown) {
        throw new Error('Hub tunnel transport torn down')
      }
      const frame: HubFrame = {
        v: 1,
        sessionID: lockedSessionID,
        kind: 'message',
        seq: outboundSeq++,
        body: value as unknown as Extract<HubFrame, { kind: 'message' }>['body'],
      }
      try {
        const published = hub.publish({
          senderDID: localDID,
          topicID: sendTopicID,
          payload: encodeFrame(frame),
        })
        await raceSignal(published, lifetime.signal)
      } catch (cause) {
        teardown(new Error('Hub tunnel write failed', { cause }))
        throw cause
      }
      markActivity()
    },
    close() {
      teardown()
    },
    abort() {
      teardown()
    },
  })

  const transport = new Transport<R, W>({ stream: { readable, writable } })

  if (signal != null && signal.aborted !== true) {
    abortHandler = (): void => {
      teardown(new AbortInterruption({ cause: signal.reason }))
    }
    signal.addEventListener('abort', abortHandler, { once: true })
  }

  transport.events.on('disposed', () => {
    teardown()
    if (refused) sessionEndWait.abort()
  })

  void subscribed.then(() => {
    if (refusal != null) refuse(refusal.error)
  })

  if (!torndown && reconnectTimeoutMs != null && hub.events != null) {
    const armReconnectTimer = (): void => {
      if (torndown || reconnectTimer != null) return
      reconnectTimer = setTimeout(() => {
        reconnectTimer = undefined
        if (torndown) return
        teardown(new HubReconnectingError('reconnect timeout exceeded'))
      }, reconnectTimeoutMs)
    }
    unsubscribeEvents = hub.events.on('status', (event) => {
      if (torndown) return
      switch (event.type) {
        case 'reconnecting':
        case 'disconnected':
          armReconnectTimer()
          return
        case 'connected':
          clearReconnectTimer()
          return
        case 'subscriptionFailed':
          if (event.topicID === receiveTopicID && isRefusedTopic(event.error)) refuse(event.error)
          return
      }
    })
  }

  return transport
}
