import { RequestTimeoutError } from '@enkaku/client'
import type { BroadcastBus } from '@kumiai/broadcast'
import { HubErrors, type StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubChainCapability,
  HubFetchTopicResult,
  HubProofFactory,
  HubPublishTransition,
  HubReceiveSubscription,
  HubSubscribeOptions,
  LogHub,
  MailboxHub,
} from '@kumiai/hub-tunnel'
import { defer, onAbort, raceSignal } from '@sozai/async'
import { getReporter } from '@sozai/log'
import { createRuntime, type Now } from '@sozai/runtime'

import { asDeliveryPosition, type DeliveryPosition } from './cursor.js'
import { PeerDisposedError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import { InstalledProofUnavailableError } from './proof-readiness.js'

export type SubscribeFailure = {
  topicID: string
  error: unknown
  permanent: boolean
}

const DEFAULT_SUBSCRIBE_RETRY_DELAYS_MS: ReadonlyArray<number> = [100, 500, 2_000, 10_000]

const DEFAULT_ACK_TTL_MS = 60_000

const DEFAULT_ANSWER_TIMEOUT_MS = 30_000

export type ReceiveLaneEnded = {
  error?: unknown
}

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

const warnSubscribeFailed = (failure: SubscribeFailure): void => {
  report(
    `hub refused the subscription to ${failure.topicID}` +
      `${failure.permanent ? ' (permanently)' : ' (after exhausting retries)'}. ` +
      'This peer receives nothing on that topic and cannot pull it; every publish and fetch on ' +
      'it now throws. Wire `onSubscribeFailed` to handle this.',
    failure.error,
  )
}

const warnReceiveEnded = (ended: ReceiveLaneEnded): void => {
  report(
    'the hub push lane ended and will not restart on its own. This peer will receive nothing ' +
      'further — no error, and every call keeps succeeding — until the host reconnects and ' +
      'builds a new peer. Wire `onReceiveEnded` to handle this.',
    ended.error,
  )
}

export type HubMuxParams = {
  monotonicNow?: Now
  hub: LogHub
  localDID: string
  onSubscribeFailed?: (failure: SubscribeFailure) => void
  onReceiveEnded?: (ended: ReceiveLaneEnded) => void
  subscribeRetryDelaysMs?: ReadonlyArray<number>
  assertPublishing?: (publication: MuxPublishParams) => void
  ackTTLMs?: number
  answerTimeoutMs?: number
}

export type InboundListener = (message: StoredMessage, ack: () => void) => void

export type MuxPublishParams = {
  node?: string
  topicID: string
  payload: Uint8Array
  retain?: 'log' | 'mailbox'
  expectedHead?: string | null
  publishID?: string
  transition?: HubPublishTransition
  proof?: HubProofFactory
}

export type FetchGuard = {
  assert: () => void
  signal: AbortSignal
}

export type MuxFetchTopicParams = {
  requireBound?: string
  node?: string
  topicID: string
  after?: string
  limit?: number
  proof?: HubProofFactory
  liveHead?: true
  bound?: true
  guard?: FetchGuard
  waitsForProof?: boolean
}

export type OnInboundParams = {
  topicID: string
  listener: InboundListener
  options?: HubSubscribeOptions
}

export type HubMux = {
  start: () => void
  chain: HubChainCapability | undefined
  bus: Omit<BroadcastBus, 'publish'> & {
    publish: (params: Pick<MuxPublishParams, 'topicID' | 'payload' | 'node'>) => Promise<void>
  }
  mailbox: Omit<MailboxHub, 'publish'> & {
    publish: (
      params: Parameters<MailboxHub['publish']>[0] & { node?: string },
    ) => ReturnType<MailboxHub['publish']>
  }
  publish: (params: MuxPublishParams) => Promise<{ sequenceID: string }>
  retainTopic: (topicID: string, options?: HubSubscribeOptions) => void
  waitForSubscription: (topicID: string) => Promise<void> | undefined
  waitForAnswer: (topicID: string) => Promise<void> | undefined
  rearmTopic: (topicID: string) => void
  rearmRefusedTopics: () => void
  fetchTopic: (params: MuxFetchTopicParams) => Promise<HubFetchTopicResult>
  onInbound: (params: OnInboundParams) => () => void
  dispose: () => Promise<void>
  suspendPublishing: () => void
}

type Sink = {
  push: (message: StoredMessage) => void
  close: () => void
  topicID?: string
}

type Holder = InboundListener | Sink | symbol

type PendingAck = {
  holders: Set<Holder>
  position: DeliveryPosition
  claimedAt: number
  unmatched?: StoredMessage
}

type AnswerWaiter = {
  settle: () => void
  proofUnavailable: (error: InstalledProofUnavailableError) => void
}

type AskingSubscription = {
  kind: 'asking'
  ready: Promise<void>
  abort: AbortController
  askAgain: boolean
  proofWait?: InstalledProofUnavailableError
  waiters: Set<AnswerWaiter>
}

type TopicSubscription =
  | AskingSubscription
  | { kind: 'held' }
  | {
      kind: 'refused'
      error: unknown
      permanent: boolean
      proofFailed: boolean
      options: HubSubscribeOptions | undefined
    }

type WhenAskedParams = {
  asking: AskingSubscription
  signals?: Array<AbortSignal>
  waitsForProof?: boolean
  timeoutMs?: number
}

function isPermanentSubscribeFailure(error: unknown): boolean {
  return HubErrors.isDirect(error, 'RETENTION_EXCEEDED', 'AUTHORIZATION_DENIED', 'TOPIC_DENIED')
}

export function createHubMux(params: HubMuxParams): HubMux {
  const { hub, localDID } = params
  const monotonicNow = params.monotonicNow ?? createRuntime().monotonicNow
  const onSubscribeFailed = params.onSubscribeFailed ?? warnSubscribeFailed
  const onReceiveEnded = params.onReceiveEnded ?? warnReceiveEnded
  const retryDelaysMs = params.subscribeRetryDelaysMs ?? DEFAULT_SUBSCRIBE_RETRY_DELAYS_MS
  const ackTTLMs = params.ackTTLMs ?? DEFAULT_ACK_TTL_MS
  const answerTimeoutMs = params.answerTimeoutMs ?? DEFAULT_ANSWER_TIMEOUT_MS

  const listeners = new Map<string, Set<InboundListener>>()
  const refcount = new Map<string, number>()
  const subscriptions = new Map<string, TopicSubscription>()
  const topicOptions = new Map<string, HubSubscribeOptions | undefined>()
  const sinks = new Set<Sink>()
  let started = false
  let disposed = false
  let disposePromise: Promise<void> | undefined
  const suspended = new AbortController()
  const suspendPublishing = (): void => {
    if (!suspended.signal.aborted)
      suspended.abort(new PeerDisposedError('mux: suspended at dispose'))
  }

  const sleeping = new Set<() => void>()

  const sleep = (ms: number): Promise<void> => {
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        clearTimeout(timer)
        sleeping.delete(wake)
        resolve()
      }
      const timer = setTimeout(wake, ms)
      sleeping.add(wake)
    })
  }

  const reportFailure = (failure: SubscribeFailure): void => {
    try {
      onSubscribeFailed?.(failure)
    } catch {}
  }

  type AttemptSubscribeParams = {
    topicID: string
    options: HubSubscribeOptions | undefined
    attempt: number
    asking: AskingSubscription
  }

  const attemptSubscribe = async ({
    topicID,
    options,
    attempt,
    asking,
  }: AttemptSubscribeParams): Promise<void> => {
    const { signal } = asking.abort
    asking.askAgain = false
    let proofFailed = false
    const proof = options?.proof
    try {
      await hub.subscribe({
        subscriberDID: localDID,
        topicID,
        ...options,
        ...(proof == null
          ? {}
          : {
              proof: async () => {
                try {
                  return await proof()
                } catch (error) {
                  proofFailed = true
                  throw error
                }
              },
            }),
      })
      if (disposed || signal.aborted) return
      subscriptions.set(topicID, { kind: 'held' })
      return
    } catch (error) {
      if (disposed || signal.aborted) return
      if (error instanceof InstalledProofUnavailableError) {
        asking.proofWait = error
        for (const waiter of asking.waiters) waiter.proofUnavailable(error)
        try {
          await error.wait(signal)
        } catch {
          return
        }
        if (disposed || signal.aborted) return
        return attemptSubscribe({ topicID, options, attempt, asking })
      }
      const permanent = proofFailed || isPermanentSubscribeFailure(error)
      const delay = retryDelaysMs[attempt]
      if (permanent || delay === undefined) {
        if (asking.askAgain && !proofFailed) {
          return attemptSubscribe({
            topicID,
            options: topicOptions.get(topicID),
            attempt: 0,
            asking,
          })
        }
        subscriptions.set(topicID, {
          kind: 'refused',
          error,
          permanent,
          proofFailed,
          options,
        })
        reportFailure({ topicID, error, permanent })
        return
      }
      await sleep(delay)
      if (disposed || signal.aborted) return
      await attemptSubscribe({ topicID, options, attempt: attempt + 1, asking })
    }
  }

  const startSubscribe = ({
    topicID,
    options,
  }: {
    topicID: string
    options: HubSubscribeOptions | undefined
  }): void => {
    const previous = subscriptions.get(topicID)
    if (previous?.kind === 'asking') previous.abort.abort()
    const abort = new AbortController()
    let settle: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      settle = resolve
    })
    const asking: AskingSubscription = {
      kind: 'asking',
      ready,
      abort,
      askAgain: false,
      waiters: new Set(),
    }
    const settleWaiters = () => {
      for (const waiter of asking.waiters) waiter.settle()
    }
    onAbort(abort.signal, settleWaiters)
    subscriptions.set(topicID, asking)
    void attemptSubscribe({ topicID, options, attempt: 0, asking }).finally(() => {
      settle()
      settleWaiters()
    })
  }

  const retain = (topicID: string, options?: HubSubscribeOptions): void => {
    if (disposed) return
    refcount.set(topicID, (refcount.get(topicID) ?? 0) + 1)
    const previous = topicOptions.get(topicID)
    const upgraded = previous?.proof == null && options?.proof != null
    const retainedOptions =
      previous?.proof == null ? options : { ...options, proof: previous.proof }
    topicOptions.set(topicID, retainedOptions)
    if (!started) return
    const state = subscriptions.get(topicID)
    if (state == null) {
      startSubscribe({ topicID, options: retainedOptions })
      return
    }
    if (state.kind !== 'refused') {
      if (upgraded) {
        const retained = retainedOptions
        const ready = state.kind === 'asking' ? state.ready : Promise.resolve()
        void ready.then(() => {
          if (
            !disposed &&
            refcount.has(topicID) &&
            (state.kind !== 'asking' || !state.abort.signal.aborted)
          )
            startSubscribe({ topicID, options: retained })
        })
      }
      return
    }
    if (
      state.permanent &&
      (retainedOptions?.retention == null || retainedOptions.retention === state.options?.retention)
    ) {
      return
    }
    startSubscribe({ topicID, options: retainedOptions })
  }

  const rearmTopic = (topicID: string): void => {
    if (disposed) return
    const state = subscriptions.get(topicID)
    if (state?.kind !== 'refused') return
    const { options } = state
    subscriptions.delete(topicID)
    if ((refcount.get(topicID) ?? 0) > 0) {
      startSubscribe({ topicID, options })
    }
  }

  const rearmRefusedTopics = (): void => {
    if (disposed) return
    const refused: Array<string> = []
    for (const [topicID, state] of subscriptions) {
      if (state.kind === 'asking') state.askAgain = true
      else if (state.kind === 'refused' && !state.proofFailed) refused.push(topicID)
    }
    for (const topicID of refused) rearmTopic(topicID)
  }

  const whenAsked = async ({
    asking,
    signals = [],
    waitsForProof = false,
    timeoutMs = waitsForProof ? undefined : answerTimeoutMs,
  }: WhenAskedParams): Promise<void> => {
    if (!waitsForProof && asking.proofWait?.isPending()) throw asking.proofWait
    const { promise, resolve, reject } = defer<void>()
    const waiter: AnswerWaiter = {
      settle: resolve,
      proofUnavailable: waitsForProof ? () => {} : reject,
    }
    asking.waiters.add(waiter)
    const timer =
      timeoutMs == null
        ? undefined
        : setTimeout(
            () => reject(new RequestTimeoutError('hub/v1/subscribe', timeoutMs)),
            timeoutMs,
          )
    const detach = signals.map((signal) => onAbort(signal, () => reject(signal.reason)))
    try {
      await promise
    } finally {
      clearTimeout(timer)
      asking.waiters.delete(waiter)
      for (const stop of detach) stop()
    }
  }

  const waitForSubscription = (topicID: string): Promise<void> | undefined => {
    const state = subscriptions.get(topicID)
    if (disposed || state?.kind !== 'asking') return
    return whenAsked({
      asking: state,
      signals: [suspended.signal],
      waitsForProof: true,
      timeoutMs: answerTimeoutMs,
    }).then(() => waitForSubscription(topicID))
  }

  const waitForAnswer = (topicID: string): Promise<void> | undefined => {
    const state = subscriptions.get(topicID)
    if (disposed || state?.kind !== 'asking') return
    return whenAsked({ asking: state }).catch(() => {})
  }

  const assertSubscribable = (topicID: string): void => {
    const state = subscriptions.get(topicID)
    if (state?.kind === 'refused') throw state.error
  }

  const release = (topicID: string): void => {
    const current = refcount.get(topicID) ?? 0
    if (current <= 0) return
    const next = current - 1
    if (next === 0) {
      refcount.delete(topicID)
      const state = subscriptions.get(topicID)
      if (state?.kind !== 'held') topicOptions.delete(topicID)
      if (state?.kind === 'asking') {
        state.abort.abort()
        subscriptions.delete(topicID)
      }
    } else refcount.set(topicID, next)
  }

  const onInbound = ({ topicID, listener, options }: OnInboundParams): (() => void) => {
    let set = listeners.get(topicID)
    if (set == null) {
      set = new Set()
      listeners.set(topicID, set)
    }
    set.add(listener)
    retain(topicID, options)
    sweepPending(monotonicNow())
    const handoffs: Array<{ sequenceID: string; entry: PendingAck; message: StoredMessage }> = []
    for (const [sequenceID, entry] of pending) {
      const message = entry.unmatched
      if (message?.topicID !== topicID) continue
      entry.unmatched = undefined
      entry.holders.clear()
      entry.holders.add(listener)
      handoffs.push({ sequenceID, entry, message })
    }
    for (const { sequenceID, entry, message } of handoffs) {
      if (disposed || pending.get(sequenceID) !== entry) continue
      try {
        listener(message, () => releaseClaim(sequenceID, listener))
      } catch {}
    }
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = listeners.get(topicID)
      current?.delete(listener)
      if (current != null && current.size === 0) listeners.delete(topicID)
      release(topicID)
    }
  }

  let subscription: HubReceiveSubscription | undefined
  let iterator: AsyncIterator<StoredMessage> | undefined

  const pending = new Map<string, PendingAck>()

  const ackUpstream = (position: DeliveryPosition): void => {
    try {
      void Promise.resolve(subscription?.ack?.(position)).catch(() => {})
    } catch {}
  }

  const releaseClaim = (sequenceID: string, holder: Holder): void => {
    const entry = pending.get(sequenceID)
    if (entry == null) return
    entry.holders.delete(holder)
    if (entry.holders.size > 0) return
    pending.delete(sequenceID)
    ackUpstream(entry.position)
  }

  const abandonSink = (sink: Sink): void => {
    sink.close()
    sinks.delete(sink)
    for (const [sequenceID, entry] of pending) {
      if (!entry.holders.delete(sink)) continue
      if (entry.holders.size === 0) pending.delete(sequenceID)
    }
  }

  const sweepPending = (now: number): void => {
    const cutoff = now - ackTTLMs
    for (const [sequenceID, entry] of pending) {
      if (entry.claimedAt > cutoff) break
      pending.delete(sequenceID)
    }
  }

  const reportEnded = (ended: ReceiveLaneEnded): void => {
    if (disposed) return
    try {
      onReceiveEnded?.(ended)
    } catch {}
  }
  const receive = async (activeIterator: AsyncIterator<StoredMessage>): Promise<void> => {
    while (true) {
      let result: IteratorResult<StoredMessage>
      try {
        result = await activeIterator.next()
      } catch (error) {
        reportEnded({ error })
        return
      }
      if (disposed) return
      if (result.done) {
        reportEnded({})
        return
      }
      const message = result.value
      const now = monotonicNow()
      sweepPending(now)

      const matchedListeners = [...(listeners.get(message.topicID) ?? [])]

      const position = asDeliveryPosition(message.sequenceID)

      const drainClaim: Holder = Symbol('drain claim')
      const entry: PendingAck = {
        holders: new Set<Holder>([drainClaim, ...matchedListeners]),
        position,
        claimedAt: now,
      }
      pending.delete(message.sequenceID)
      pending.set(message.sequenceID, entry)

      for (const listener of matchedListeners) {
        try {
          listener(message, () => releaseClaim(message.sequenceID, listener))
        } catch {}
      }

      const matchedSinks = [...sinks].filter(
        (sink) => sink.topicID == null || sink.topicID === message.topicID,
      )
      for (const sink of matchedSinks) entry.holders.add(sink)

      if (matchedListeners.length > 0 || matchedSinks.length > 0) {
        releaseClaim(message.sequenceID, drainClaim)
      } else {
        entry.unmatched = message
      }

      for (const sink of matchedSinks) {
        try {
          sink.push(message)
        } catch {}
      }
    }
  }

  const start = (): void => {
    if (disposed || started) return
    started = true
    subscription = hub.receive({ subscriberDID: localDID })
    iterator = subscription[Symbol.asyncIterator]()
    void receive(iterator)
    for (const topicID of refcount.keys())
      startSubscribe({ topicID, options: topicOptions.get(topicID) })
  }

  const bus: HubMux['bus'] = {
    publish: async ({ topicID, payload, node }) => {
      if (suspended.signal.aborted) throw new PeerDisposedError('mux: publish after dispose')
      assertSubscribable(topicID)
      assertFrameFits(payload)
      const publication = { topicID, payload, ...(node == null ? {} : { node }) }
      params.assertPublishing?.(publication)
      await raceSignal(
        Promise.resolve(hub.publish({ senderDID: localDID, ...publication })),
        suspended.signal,
      )
    },
    subscribe: ({ topicID, onMessage }) =>
      onInbound({ topicID, listener: (message, ack) => onMessage(message.payload, ack) }),
  }

  const mailbox: HubMux['mailbox'] = {
    publishSignal: suspended.signal,
    ...(hub.events == null ? {} : { events: hub.events }),
    ...(hub.info == null ? {} : { info: hub.info.bind(hub) }),
    publish: async (publishParams) => {
      if (suspended.signal.aborted) throw new PeerDisposedError('mux: publish after dispose')
      assertSubscribable(publishParams.topicID)
      assertFrameFits(publishParams.payload)
      params.assertPublishing?.(publishParams)
      return await raceSignal(Promise.resolve(hub.publish(publishParams)), suspended.signal)
    },
    subscribe: ({ subscriberDID: _subscriberDID, topicID }) => {
      retain(topicID)
    },
    unsubscribe: ({ subscriberDID: _subscriberDID, topicID }) => {
      release(topicID)
    },
    receive: ({ subscriberDID: _subscriberDID, ...options }): HubReceiveSubscription => {
      const queue: Array<StoredMessage> = []
      let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
      let closed = false
      const sink: Sink = {
        push: (message) => {
          if (closed) return
          if (resolveNext != null) {
            const resolve = resolveNext
            resolveNext = undefined
            resolve({ value: message, done: false })
          } else {
            queue.push(message)
          }
        },
        close: () => {
          closed = true
          if (resolveNext != null) {
            const resolve = resolveNext
            resolveNext = undefined
            resolve({ value: undefined as unknown as StoredMessage, done: true })
          }
        },
        topicID: options?.topicID,
      }
      sinks.add(sink)
      const remove = () => abandonSink(sink)
      const iter: AsyncIterator<StoredMessage> = {
        next: () => {
          if (queue.length > 0) {
            return Promise.resolve({ value: queue.shift() as StoredMessage, done: false })
          }
          if (closed) {
            return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
          }
          return new Promise((resolve) => {
            resolveNext = resolve
          })
        },
        return: () => {
          remove()
          return Promise.resolve({ value: undefined as unknown as StoredMessage, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]: () => iter,
        return: remove,
        ack: (sequenceID) => releaseClaim(sequenceID, sink),
      }
    },
  }

  const assertPublishing = params.assertPublishing

  const publish = async (params: MuxPublishParams): Promise<{ sequenceID: string }> => {
    if (suspended.signal.aborted) throw new PeerDisposedError('mux: publish after dispose')
    if (params.transition?.rotation == null || params.transition.delegation == null)
      assertSubscribable(params.topicID)
    assertFrameFits(params.payload)
    assertPublishing?.(params)
    return await raceSignal(
      Promise.resolve(
        hub.publish({
          senderDID: localDID,
          topicID: params.topicID,
          ...(params.node != null ? { node: params.node } : {}),
          payload: params.payload,
          ...(params.retain != null ? { retain: params.retain } : {}),
          ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
          ...(params.publishID != null ? { publishID: params.publishID } : {}),
          ...(params.transition != null ? { transition: params.transition } : {}),
          ...(params.proof != null ? { proof: params.proof } : {}),
        }),
      ),
      suspended.signal,
    )
  }

  const fetchTopic = async (params: MuxFetchTopicParams): Promise<HubFetchTopicResult> => {
    const signals = [suspended.signal, ...(params.guard == null ? [] : [params.guard.signal])]
    let state = subscriptions.get(params.topicID)
    while (state?.kind === 'asking') {
      await whenAsked({ asking: state, signals, waitsForProof: params.waitsForProof })
      state = subscriptions.get(params.topicID)
    }
    if (suspended.signal.aborted) throw new PeerDisposedError('mux: fetch after dispose')
    params.guard?.assert()
    assertSubscribable(params.topicID)
    return await raceSignal(
      Promise.resolve(
        hub.fetchTopic({
          subscriberDID: localDID,
          topicID: params.topicID,
          ...(params.node != null ? { node: params.node } : {}),
          ...(params.requireBound != null ? { requireBound: params.requireBound } : {}),
          ...(params.after != null ? { after: params.after } : {}),
          ...(params.limit != null ? { limit: params.limit } : {}),
          ...(params.proof != null ? { proof: params.proof } : {}),
          ...(params.liveHead === true ? { liveHead: params.liveHead } : {}),
          ...(params.bound === true ? { bound: params.bound } : {}),
        }),
      ),
      suspended.signal,
    )
  }

  return {
    start,
    get chain() {
      return hub.chain
    },
    bus,
    mailbox,
    publish,
    retainTopic: (topicID, options) => {
      retain(topicID, options)
    },
    waitForSubscription,
    waitForAnswer,
    rearmTopic,
    rearmRefusedTopics,
    fetchTopic,
    onInbound,
    suspendPublishing,
    dispose: () => {
      if (disposePromise != null) return disposePromise
      disposed = true
      suspendPublishing()
      disposePromise = (async () => {
        for (const state of subscriptions.values()) if (state.kind === 'asking') state.abort.abort()
        for (const wake of [...sleeping]) wake()
        pending.clear()
        for (const sink of [...sinks]) {
          sink.close()
          sinks.delete(sink)
        }
        refcount.clear()
        listeners.clear()
        subscription?.return?.()
        const closed = iterator?.return?.()
        if (closed != null) void Promise.resolve(closed).catch(() => {})
      })()
      return disposePromise
    },
  }
}
