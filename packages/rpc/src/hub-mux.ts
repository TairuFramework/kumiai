import type { BroadcastBus } from '@kumiai/broadcast'
import {
  AuthorizationDeniedError,
  RetentionExceededError,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import type {
  HubFetchTopicResult,
  HubReceiveSubscription,
  HubSubscribeOptions,
  LogHub,
  MailboxHub,
  MailboxHubEvents,
} from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import { getReporter } from '@sozai/log'

import { asDeliveryPosition, assertLogPosition, type DeliveryPosition } from './cursor.js'
import type { DrainFetchTicket } from './drain-reservation.js'
import { PeerDisposedError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import type { IntakeRequest } from './intake-budget.js'
import { createRetainedIngress, type RetainedIngress } from './retained-ingress.js'
import { recordWireUse, type SourceWireGate, type WireUse } from './source-wire.js'

/**
 * An internal subscribe request the hub definitively refused, permanently or after retries.
 * A refused upgrade preserves the previously admitted window. Without an earlier admission,
 * the peer cannot receive or pull the topic, and every publish and fetch throws the refusal.
 */
export type SubscribeFailure = {
  topicID: string
  error: unknown
  /**
   * True when the hub settled it (e.g. RetentionExceededError) and no retry was attempted; false
   * when it was retried to the end of the schedule and never succeeded.
   */
  permanent: boolean
}

/**
 * Backoff for a TRANSIENT subscribe failure, in ms. Short enough that an ordinary reconnect blip
 * heals before the first lane operation, bounded so a hub that is answering "no" in a shape this
 * code cannot classify is not asked forever.
 */
const DEFAULT_SUBSCRIBE_RETRY_DELAYS_MS: ReadonlyArray<number> = [100, 500, 2_000, 10_000]

/** 60s: far above any real local handling time, far below the store's 30-day age bound. */
const DEFAULT_ACK_TTL_MS = 60_000

/**
 * The push lane has ended, and it will not restart on its own.
 *
 * `receive` is one long-lived channel and this mux drains it once. When it ends — the hub refused
 * it, the connection died, the server replaced it with a newer one for the same DID — nothing
 * downstream is told: every listener simply stops being called, and a peer that is only READING
 * looks identical to a peer whose group has gone quiet. That silence is the defect. The host owns
 * the connection, so the host is the only thing that can reconnect it; this is how it finds out
 * it has to.
 */
export type ReceiveLaneEnded = {
  /** What the drain threw, or `undefined` when the channel simply ended. */
  error?: unknown
}

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

const warnSubscribeFailed = (failure: SubscribeFailure): void => {
  report(
    `hub refused the subscription to ${failure.topicID}` +
      `${failure.permanent ? ' (permanently)' : ' (after exhausting retries)'}. ` +
      'The requested window is unavailable. An already admitted subscription keeps its previous ' +
      'window; otherwise every publish and fetch on this topic now throws. ' +
      'Wire `onSubscribeFailed` to handle this.',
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
  /** The real hub. It must serve a log: the commit lane reads one. */
  hub: LogHub
  sourceWire: SourceWireGate
  retainedIngress?: RetainedIngress
  /** Authenticated DID used to drain `hub.receive` and stamp bus publishes. */
  localDID: string
  /** Leave receive idle until start. Default: eager. */
  deferredStart?: boolean
  /** Network policy, including disposed public-session cleanup. */
  networkAllowed?: () => boolean
  /** Source lifecycle and safety policy, checked before receive, retain and subscribe attempts. */
  sourceAllowed?: () => boolean
  /**
   * Called for an internal request the hub definitively refused. A refused upgrade keeps the
   * previously admitted window. Otherwise every publish and fetch on the refused topic throws (see
   * {@link createHubMux}). This exists because a peer that only READS a topic calls nothing that
   * could throw, so without it a pure consumer would sit silent — which is the whole defect.
   *
   * Fire-and-forget; a throw here is swallowed rather than allowed to kill the retry path.
   *
   * Omitted, the failure is warned to the console instead of passing silently — see
   * {@link warnSubscribeFailed}. Pass an empty handler to silence it deliberately.
   */
  onSubscribeFailed?: (failure: SubscribeFailure) => void
  /**
   * Called once when the push lane ends, for any reason. See {@link ReceiveLaneEnded}. Not called
   * on `dispose` — an ending the caller asked for is not news.
   *
   * Fire-and-forget: a throw here is swallowed rather than allowed to escape into the drain.
   *
   * Omitted, the condition is warned to the console instead of passing silently — see
   * {@link warnReceiveEnded}. Pass an empty handler to silence it deliberately.
   */
  onReceiveEnded?: (ended: ReceiveLaneEnded) => void
  /** Backoff schedule for transient subscribe failures. Default {@link DEFAULT_SUBSCRIBE_RETRY_DELAYS_MS}. */
  subscribeRetryDelaysMs?: ReadonlyArray<number>
  /**
   * How long a delivered message waits for its holders to ack before the claim is dropped.
   * Default {@link DEFAULT_ACK_TTL_MS}. Expiry drops the claim WITHOUT acking — acking a frame no
   * holder handled would be a false success; the hub's age bound reclaims it. Internal: not
   * surfaced on `GroupPeerParams`, wired only for this package's tests.
   */
  ackTTLMs?: number
}

/**
 * An onInbound listener. `ack` marks the message durably handled so a durable
 * hub stops redelivering it; a listener that does not need the durability gate
 * (e.g. an idempotent app consumer) may ignore it.
 */
export type InboundListener = (message: StoredMessage, ack: () => void) => void

export type MuxPublishParams = {
  use?: WireUse
  topicID: string
  payload: Uint8Array
  /** Retention class. Absent: 'mailbox'. Only a 'log' publish moves the topic's head. */
  retain?: 'log' | 'mailbox'
  /**
   * Compare-and-set on the topic's head. Absent: append unconditionally. `null`: append
   * only while the topic has never had a log publish. A loser gets HeadMismatchError and
   * the store is left exactly as it was found.
   */
  expectedHead?: string | null
  /** Idempotency key: a republish of an accepted one returns its sequenceID and appends nothing. */
  publishID?: string
}

export const APP_OUTSTANDING_FETCHES_MAX = 2

export class AppFetchBusyError extends Error {
  override name = 'AppFetchBusyError'
}

export type MuxFetchTopicParams = {
  topicID: string
  /** Exclusive cursor: entries after this log position. Absent: from the oldest retained. */
  after?: string
  limit?: number
  signal?: AbortSignal
  /** Explicit traversal ticket, preserved even when the caller wraps its abort signal. */
  drainTicket?: DrainFetchTicket
  /** Actual reserved limit, reported before invoking transport. */
  onLimit?: (limit: number) => void
}

export type HubMux = {
  retainedIngress: () => RetainedIngress
  /** Synchronous raw ingress, before policy waits, cancellation or response slicing. */
  observeIngress: (observer: (message: StoredMessage, via: 'push' | 'fetch') => void) => () => void
  observationHealth: () => number
  observing: () => boolean
  unmatchedPending: () => Array<StoredMessage>
  /** Start receive at most once, while network is allowed. */
  start: () => void
  /** Retry demanded subscriptions and wake the safety-paused receive drain. */
  resume: () => void
  readonly bus: BroadcastBus
  /** A mailbox-shaped view of the drain, for the directed tunnels. It carries no log. */
  readonly mailbox: MailboxHub
  readonly events: MailboxHubEvents
  /** Ends on upstream lane termination or disposal. */
  readonly laneEnded: AbortSignal
  /** A caller-owned hold, with admission and retention upgrades awaited. */
  subscribeMailbox: (
    topicID: string,
    options?: HubSubscribeOptions,
  ) => {
    ready: Promise<void>
    release: () => Promise<void>
  }
  receiveMailbox: (params: {
    topicID: string
    maxQueueSize: number
    onOverflow: () => void
  }) => HubReceiveSubscription
  publish: (params: MuxPublishParams) => Promise<{ sequenceID: string }>
  /**
   * Subscribe the local DID to a topic with NO listener, and never release it. The hub gates a
   * topic fetch on the caller's own subscription, so a reader that only wants to PULL a topic
   * still has to be a subscriber of it — and it is also what asks the hub to hold the log.
   *
   * Not paired with a release, deliberately: an app topic is subscribed for the member's whole
   * life (a rotation tears down listeners, never subscriptions), so there is no later moment
   * this could correctly be undone at. Held or in-flight internal requests keep the first caller's
   * options. A public admission can be upgraded to the peer's explicit retention. A topic the hub
   * REFUSED is not held, so a later retain asks again, carrying its own `options`.
   */
  retainTopic: (topicID: string, options?: HubSubscribeOptions) => void
  /**
   * Clear a latched subscribe refusal and ask once more, for a topic whose refusal may now be
   * answered differently — an `AuthorizationDeniedError` cleared by the peer since becoming a group
   * member, above all. Single-shot: it re-asks exactly once and re-latches if the hub still refuses,
   * so the host calls it on each authorization change rather than to poll. A no-op unless the topic
   * is currently refused and still retained; re-asks with the options the hub refused.
   */
  rearmTopic: (topicID: string) => void
  /**
   * Rearm every currently-refused topic at once — the group-wide {@link rearmTopic}, for a caller
   * that has become authorized and does not track which topics were individually refused.
   */
  rearmRefusedTopics: () => void
  /** Pull a topic's log as the local DID. */
  fetchTopic: (params: MuxFetchTopicParams) => Promise<HubFetchTopicResult>
  /** Includes cancelled calls until the underlying fetch settles and observation finishes. */
  outstandingAppRequests: () => Array<{ limit: number; settled: Promise<void> }>
  /** Notify when an app fetch slot is available, including availability at registration. */
  onAppFetchAvailable: (listener: () => void) => () => void
  onInbound: (
    topicID: string,
    listener: InboundListener,
    options?: HubSubscribeOptions,
  ) => () => void
  /**
   * Stop the drain and drop every local listener. Peer-owned subscriptions stay durable;
   * public-only session topics are unsubscribed best-effort.
   */
  dispose: () => Promise<void>
  /**
   * Refuse every publish from now on, WITHOUT awaiting anything — the belt to `dispose`'s
   * suspenders. A lane op that already passed its own `assertLive` can still be running inside a
   * host's commit mutex when the host calls `dispose()`; `dispose()` cannot safely wait for that
   * mutex to drain (see {@link createHubMux}'s note on `publishSuspended`), so it calls this FIRST
   * — synchronously, before awaiting anything else — closing the window an op could otherwise run
   * through and land a write on the wire after the host believes the peer is gone.
   */
  suspendPublishing: () => void
}

type Sink = {
  push: (message: StoredMessage) => void
  close: () => void
  /** The topic this sink reads, when it named one. Absent: it takes every message. */
  topicID?: string
}

// `symbol` admits the drain's own claim as a distinct holder identity.
type Holder = InboundListener | Sink | symbol

/**
 * Holders of one delivered message that have not yet released it. A SET OF IDENTITIES, never a
 * counter (mirrors `LogEntry.pendingFor` in `hub-server/src/memoryStore.ts`): a double-ack is a
 * no-op, where a counter would reach zero and free a frame other holders still hold.
 */
type PendingAck = {
  holders: Set<Holder>
  position: DeliveryPosition
  claimedAt: number
  unmatched?: StoredMessage
  abandoned?: boolean
}

type TopicDemand = { options: HubSubscribeOptions | undefined; public: boolean }

type SubscribePolicy = { public?: boolean; preserveHeld?: boolean }

/**
 * The state of the SUBSCRIPTION at the hub, per topic — deliberately NOT the refcount, which
 * counts local listeners. Conflating the two is the defect this replaces: a listener registration
 * bumped the count, the count gated the subscribe, and a REFUSED subscribe left behind a count
 * saying "held" about a topic the hub had said no to. Nothing ever asked again, and every later
 * fetch of that topic died of `NotSubscribedError` forever.
 *
 * `asking` covers the in-flight request AND the gaps between retries: a topic being asked for is
 * not asked for twice concurrently, but a topic that has been refused is not "held" and the next
 * retain is a fresh chance to ask.
 */
type TopicSubscription =
  | { kind: 'deferred'; options: HubSubscribeOptions | undefined }
  | {
      kind: 'asking'
      admittedBy: 'public' | 'internal'
      ready: Promise<void>
      failure?: { error: unknown; retention: number | undefined }
    }
  | { kind: 'held' }
  /**
   * `permanent` and the request `options` together decide what a later retain may do. A refusal is
   * a refusal OF A REQUEST: only a different explicit request can be answered differently, so a
   * permanent refusal of `retention: N` is cleared by a retain asking for something other than N,
   * and by nothing else. A retry-exhausted failure carries no answer at all, so any retain re-asks.
   * The full `options` is kept so an explicit {@link HubMux.rearmTopic} can re-ask with exactly the
   * request the hub refused.
   */
  | {
      kind: 'refused'
      error: unknown
      permanent: boolean
      options: HubSubscribeOptions | undefined
    }

/**
 * Permanent means the hub has ANSWERED, not that it failed. A retention above the operator's cap
 * is a settled fact about this request: retrying it is a busy loop against an answer that will
 * never change, and the peer's only route out is the host changing what it asks for. Anything
 * else — a socket that dropped, a hub mid-restart — is assumed transient and retried, because the
 * cost of retrying a failure that was really permanent is a bounded schedule, while the cost of
 * NOT retrying one that was really transient is a peer that never comes back.
 */
function isPermanentSubscribeFailure(error: unknown): boolean {
  // Name as well as instance: a hub reached over the tunnel rebuilds the error from its wire code
  // (`hubErrorFromCode`), and a host bundling two copies of hub-protocol would break `instanceof`
  // alone — turning a permanent refusal back into a retry loop, silently.
  //
  // `SubscriptionQuotaExceededError` is deliberately NOT here: a quota is clearable (it frees when
  // another peer unsubscribes), so latching it permanent would strand a topic once capacity frees.
  // Transient costs one bounded retry per hit; do not add it.
  return (
    error instanceof RetentionExceededError ||
    error instanceof AuthorizationDeniedError ||
    (error instanceof Error &&
      (error.name === 'RetentionExceededError' || error.name === 'AuthorizationDeniedError'))
  )
}

/**
 * Multiplex a single hub `receive` drain into a BroadcastBus view, a mailbox-hub view (for
 * directed tunnels), and an onInbound hook (for lazy directed-server accept).
 *
 * Per inbound message: (1) fire the topic's `onInbound` listeners, then (2) push to every matching
 * `mailbox.receive` sink (a sink naming no topic takes all; one naming a topic only that one).
 * Listeners run first so one can create a directed tunnel synchronously and still receive the
 * triggering frame. Topics are refcounted across all three views; the first registration subscribes.
 *
 * ## A subscribe the hub refuses
 *
 * The hub may refuse a subscribe (`RetentionExceededError`), leaving the peer unable to receive or
 * pull the topic. Retry answers a transient drop only; raising into `retainTopic` can't (it returns
 * before the hub answers, into callers that swallow); a host callback is optional and can't be the
 * guarantee. So the guarantee is a LATCH: a refused topic is recorded, and every `publish`,
 * `bus.publish`, `mailbox.publish` and `fetchTopic` on it throws the hub's own error rather than the
 * `NotSubscribedError` symptom — a refused peer cannot report itself healthy. `onSubscribeFailed` is
 * a convenience on top, for a pure reader that calls nothing that throws. A refused topic is not
 * held, so the next `retain` re-asks.
 *
 * Peer-owned subscriptions are durable: the hub holds undelivered frames across listener removal,
 * rotation and disposal so a returning member can find its mail. Public-only topics belong to a
 * session and are unsubscribed on final release or disposal.
 *
 * ## The init-race window
 *
 * By default the drain starts synchronously in this constructor. Deferred clients call `start`.
 * A frame arriving before registration is handed to the first topic listener within the ack TTL.
 * Expiry drops it unacked so it returns on redelivery rather than reporting false success.
 */
export function createHubMux(params: HubMuxParams): HubMux {
  const { hub, localDID, sourceWire } = params
  function invokePublish(
    request: Parameters<LogHub['publish']>[0],
    use?: WireUse,
  ): ReturnType<LogHub['publish']> {
    const publish = hub.publish
    recordWireUse(request, use)
    sourceWire.assertInvocation(use)
    return Reflect.apply(publish, hub, [request])
  }
  function invokeFetch(
    request: Parameters<LogHub['fetchTopic']>[0],
  ): ReturnType<LogHub['fetchTopic']> {
    const fetchTopic = hub.fetchTopic
    recordWireUse(request, { kind: 'fetch' })
    sourceWire.assertInvocation({ kind: 'fetch' })
    return Reflect.apply(fetchTopic, hub, [request])
  }
  function invokeSubscribe(
    request: Parameters<LogHub['subscribe']>[0],
  ): ReturnType<LogHub['subscribe']> {
    const subscribe = hub.subscribe
    recordWireUse(request, { kind: 'receive' })
    sourceWire.assertInvocation({ kind: 'receive' })
    return Reflect.apply(subscribe, hub, [request])
  }
  const onSubscribeFailed = params.onSubscribeFailed ?? warnSubscribeFailed
  const onReceiveEnded = params.onReceiveEnded ?? warnReceiveEnded
  const retryDelaysMs = params.subscribeRetryDelaysMs ?? DEFAULT_SUBSCRIBE_RETRY_DELAYS_MS
  const ackTTLMs = params.ackTTLMs ?? DEFAULT_ACK_TTL_MS

  const listeners = new Map<string, Set<InboundListener>>()
  const refcount = new Map<string, number>()
  const demands = new Map<string, TopicDemand>()
  const subscriptions = new Map<string, TopicSubscription>()
  const sinks = new Set<Sink>()
  const laneEnd = new AbortController()
  const events: MailboxHubEvents = hub.events ?? new EventEmitter()
  const heldAdmission = new Map<
    string,
    { retention: number | 'default'; admittedBy: 'public' | 'internal' }
  >()
  const peerTopics = new Set<string>()
  let disposed = false
  let started = false
  let observationHealth = 0
  let receiveEnded = false
  let observationPaused = false
  let observationFailed = false
  const retainedIngress = params.retainedIngress ?? createRetainedIngress()
  const observers = new Set<(message: StoredMessage, via: 'push' | 'fetch') => void>()
  const observe = (message: StoredMessage, via: 'push' | 'fetch'): void => {
    let failed = false
    for (const observer of [...observers]) {
      try {
        observer(message, via)
      } catch {
        observationHealth += 1
        observationFailed = true
        failed = true
      }
    }
    if (!failed) return
    // Push sequenceIDs belong to the delivery queue; only fetch sequenceIDs name the log.
    const logPosition = via === 'fetch' ? message.sequenceID : message.logPosition
    if (logPosition == null) return
    try {
      assertLogPosition(logPosition)
      if (!(message.payload instanceof Uint8Array)) throw new TypeError('Invalid ingress payload')
    } catch (error) {
      report('invalid retained ingress', error)
      return
    }
    try {
      retainedIngress.add({ topicID: message.topicID, logPosition, bytes: message.payload })
    } catch (error) {
      // The bytes are already held even if a replacement peer's subscriber throws.
      report('retained ingress subscriber failed', error)
    }
  }
  const admissionAllowed = (): boolean =>
    (params.networkAllowed?.() ?? true) && (params.sourceAllowed?.() ?? true)
  const networkAllowed = (): boolean => !disposed && started && admissionAllowed()
  let disposePromise: Promise<void> | undefined
  /**
   * A separate flag from `disposed`, set FIRST — before `peer.dispose()` awaits anything — by
   * `suspendPublishing`. An op already inside a host's commit mutex when `dispose()` runs has
   * already passed its own entry guard and keeps running; `dispose()` cannot safely await that
   * mutex draining (host-supplied `build()`/`onAccepted()` are unbounded, and a host that calls
   * `dispose()` from inside one of them would self-deadlock). Guarding the publish funnel instead
   * awaits nothing, so it closes the window regardless of how long the op runs before it gets
   * here.
   *
   * BOUNDARY: this stops a publish that has not yet entered the mux. A publish already awaiting
   * `hub.publish` is on the wire and out of scope — see the three publish routes below.
   */
  let publishSuspended = false

  /**
   * Retry backoffs currently sleeping, each as the function that ends its sleep early.
   *
   * A timer nobody can reach still holds the process open, so a `dispose` that only sets a flag
   * leaves the caller waiting out the longest backoff for work already abandoned. Cancelling ENDS
   * the sleep rather than dropping it: clearing the timeout alone would leave the awaiting retry
   * suspended on a promise that can never settle, trading a held timer for a leaked one.
   */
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
    } catch {
      // a host's notice handler must not break the mux
    }
  }

  /**
   * Ask the hub, once, and record what it said. Runs to the first `await` SYNCHRONOUSLY, so a hub
   * whose `subscribe` registers synchronously is registered by the time `retain` returns — the
   * subscribe-then-pull ordering the commit lane depends on is unchanged.
   */
  const attemptSubscribe = async (
    topicID: string,
    options: HubSubscribeOptions | undefined,
    attempt: number,
    demand = demands.get(topicID),
    refuseRequest?: (failure: SubscribeFailure) => void,
    admittedBy: 'public' | 'internal' = 'internal',
  ): Promise<void> => {
    if (disposed || (refcount.get(topicID) ?? 0) === 0) {
      if (subscriptions.get(topicID)?.kind === 'asking') subscriptions.delete(topicID)
      return
    }
    const currentDemand = demands.get(topicID)
    if (currentDemand !== demand) {
      await startSubscribe(topicID, currentDemand?.options, {
        public: currentDemand?.public,
        preserveHeld: heldAdmission.has(topicID),
      }).ready
      return
    }
    if (!networkAllowed()) {
      if (refuseRequest != null) {
        // Keep this request and its refusal policy across the pause.
        const { promise, resolve } = defer<void>()
        resumeWaiters.add(resolve)
        await promise
        await attemptSubscribe(topicID, options, attempt, demand, refuseRequest, admittedBy)
        return
      }
      subscriptions.set(topicID, { kind: 'deferred', options })
      return
    }
    try {
      // Inside the try, and awaited: `subscribe` may reject OR throw synchronously (the type
      // allows `void`), and the old code's `Promise.resolve(...).catch()` caught only the first.
      const retention = heldAdmission.get(topicID)?.retention
      const requestedOptions =
        typeof retention === 'number'
          ? { retention: Math.max(retention, options?.retention ?? 0) }
          : options
      await invokeSubscribe({ subscriberDID: localDID, topicID, ...requestedOptions })
      if (disposed) {
        // Preserve late admissions so public release can clean them up after disposal.
        if (!peerTopics.has(topicID)) {
          heldAdmission.set(topicID, {
            retention: requestedOptions?.retention ?? 'default',
            admittedBy,
          })
        }
        return
      }
      heldAdmission.set(topicID, {
        retention: requestedOptions?.retention ?? 'default',
        admittedBy,
      })
      subscriptions.set(topicID, { kind: 'held' })
      return
    } catch (error) {
      if (disposed) return
      // A released request cannot refuse or choose options for its replacement.
      const currentDemand = demands.get(topicID)
      if (currentDemand !== demand) {
        await startSubscribe(topicID, currentDemand?.options, {
          public: currentDemand?.public,
          preserveHeld: heldAdmission.has(topicID),
        }).ready
        return
      }
      const permanent = isPermanentSubscribeFailure(error)
      const delay = retryDelaysMs[attempt]
      if (permanent || delay === undefined) {
        if (refuseRequest != null) {
          refuseRequest({ topicID, error, permanent })
          return
        }
        // The refusal is LATCHED, not just reported: see the note on `createHubMux` for why a
        // notice a host may not have wired cannot be the whole answer.
        subscriptions.set(topicID, {
          kind: 'refused',
          error,
          permanent,
          options,
        })
        reportFailure({ topicID, error, permanent })
        return
      }
      await sleep(delay)
      if (disposed) return
      await attemptSubscribe(topicID, options, attempt + 1, demand, refuseRequest, admittedBy)
    }
  }

  const startSubscribe = (
    topicID: string,
    options: HubSubscribeOptions | undefined,
    policy: SubscribePolicy = {},
  ): Extract<TopicSubscription, { kind: 'asking' }> => {
    // Not `Promise.withResolvers`: this runs on Hermes too. `attemptSubscribe` never rejects.
    let settle: () => void = () => {}
    const ready = new Promise<void>((resolve) => {
      settle = resolve
    })
    const previous = subscriptions.get(topicID)
    const asking: Extract<TopicSubscription, { kind: 'asking' }> = {
      kind: 'asking',
      admittedBy: policy.public ? 'public' : 'internal',
      ready,
    }
    subscriptions.set(topicID, asking)
    const refuseRequest =
      policy.public || policy.preserveHeld
        ? (failure: SubscribeFailure) => {
            asking.failure = { error: failure.error, retention: options?.retention }
            // Public failures belong to the asking request, never the peer's latch or host.
            if (previous?.kind === 'refused') subscriptions.set(topicID, previous)
            else if (heldAdmission.has(topicID)) subscriptions.set(topicID, { kind: 'held' })
            else subscriptions.delete(topicID)
            if (!policy.public) reportFailure(failure)
          }
        : undefined
    void attemptSubscribe(topicID, options, 0, undefined, refuseRequest, asking.admittedBy).finally(
      () => {
        // Replacement admission also answers holders waiting on the previous barrier.
        if (previous?.kind === 'asking') previous.failure = asking.failure
        settle()
      },
    )
    return asking
  }

  const retain = (topicID: string, options?: HubSubscribeOptions): void => {
    peerTopics.add(topicID)
    retainReference(topicID, options, true)
  }

  const retainReference = (
    topicID: string,
    options?: HubSubscribeOptions,
    explicit = false,
  ): Extract<TopicSubscription, { kind: 'asking' }> | undefined => {
    if (disposed) return
    if ((refcount.get(topicID) ?? 0) === 0) demands.set(topicID, { options, public: !explicit })
    refcount.set(topicID, (refcount.get(topicID) ?? 0) + 1)
    return requestSubscription(topicID, options, explicit)
  }

  const requestSubscription = (
    topicID: string,
    options: HubSubscribeOptions | undefined,
    internal: boolean,
  ): Extract<TopicSubscription, { kind: 'asking' }> | undefined => {
    if (disposed) return
    const state = subscriptions.get(topicID)
    if (state == null) {
      return startSubscribe(topicID, options, { public: !internal })
    }
    if (internal && state.kind === 'asking' && state.admittedBy === 'public') {
      // Recheck admission without counting this internal hold twice.
      void state.ready.then(() => requestSubscription(topicID, options, true))
      return
    }
    const admission = heldAdmission.get(topicID)
    if (
      internal &&
      state.kind === 'held' &&
      admission?.admittedBy === 'public' &&
      options?.retention != null &&
      (typeof admission.retention !== 'number' || admission.retention < options.retention)
    ) {
      startSubscribe(topicID, options, { preserveHeld: true })
    }
    if (state.kind !== 'refused') return state.kind === 'asking' ? state : undefined
    // Only the peer may change its refused request or explicitly rearm its latch.
    if (!internal && peerTopics.has(topicID)) return
    // A PERMANENT refusal is an answer to a specific request, and is re-asked only under a
    // different one. In particular a retain carrying NO retention does not clear it: a caller with
    // no opinion about the window must not overrule the one that had an opinion and was refused —
    // subscribing anyway would land the peer on the hub's default and quietly deliver the silent
    // downgrade the hub refused to perform, which is worse than the refusal it replaces.
    //
    // A retry-exhausted failure carries no answer, so any retain re-asks.
    if (
      state.permanent &&
      (options?.retention == null || options.retention === state.options?.retention)
    ) {
      return
    }
    return startSubscribe(topicID, options, { public: !internal })
  }

  /**
   * Clear a latched refusal so the topic is asked for once more, on the caller's word that the
   * answer may now be different. A permanent refusal — an `AuthorizationDeniedError` above all — is
   * an answer to a request made under conditions that CAN change: a peer refused because it was not
   * yet a group member is admitted moments later, and nothing about that transition re-shapes the
   * request, so the retain gate (which only re-asks under a different retention) never re-drives it.
   * This is the external-event clear the note on `createHubMux` describes, the same shape a freed
   * quota would need: the host, which owns the membership/authorization change the hub cannot see,
   * says "ask again."
   *
   * Single-shot by construction: it re-asks EXACTLY once (via `attemptSubscribe(..., 0)`), and if
   * the hub still refuses, the topic re-latches. A rearm is one fresh chance to ask, never a retry
   * loop — call it again on the next authorization change. A no-op unless the topic is currently
   * `refused` (a held or in-flight subscription is left untouched) and still has holders (a topic
   * nothing retains is not resurrected). Re-asks with the SAME `options` the hub refused.
   */
  const rearmTopic = (topicID: string): void => {
    if (!networkAllowed()) return
    const state = subscriptions.get(topicID)
    if (state?.kind !== 'refused') return
    const { options } = state
    subscriptions.delete(topicID)
    if ((refcount.get(topicID) ?? 0) > 0) {
      startSubscribe(topicID, options)
    }
  }

  /**
   * Rearm EVERY currently-refused topic — the group-wide form of {@link rearmTopic}, for a caller
   * that learns it has become authorized without tracking which individual topics were refused
   * (a freshly-admitted group member, whose whole set of group topics was refused during the window
   * before its membership landed). Snapshots the refused set first, so rearming one — which deletes
   * its subscription entry — does not disturb the iteration.
   */
  const rearmRefusedTopics = (): void => {
    if (disposed) return
    const refused: Array<string> = []
    for (const [topicID, state] of subscriptions) {
      if (state.kind === 'refused') refused.push(topicID)
    }
    for (const topicID of refused) rearmTopic(topicID)
  }

  /**
   * The enforcement half. A topic the hub refused is one this peer cannot read, so it does not go
   * on transmitting there as a full participant either: every publish and every fetch on it
   * rejects with the hub's own error.
   */
  const assertSubscribable = (topicID: string): void => {
    const state = subscriptions.get(topicID)
    if (state?.kind === 'refused') throw state.error
  }

  // Drops a local listener's reference, and NOTHING at the hub. The subscription stands: the
  // frames this member has been sent and not read are its own, and a caller that has merely
  // stopped listening has not read them.
  const release = (topicID: string): void => {
    const current = refcount.get(topicID) ?? 0
    if (current <= 0) return
    const next = current - 1
    if (next === 0) {
      refcount.delete(topicID)
      demands.delete(topicID)
      if (subscriptions.get(topicID)?.kind === 'deferred') subscriptions.delete(topicID)
    } else refcount.set(topicID, next)
  }

  const unsubscribeMailboxTopic = async (topicID: string): Promise<void> => {
    if (peerTopics.has(topicID) || (refcount.get(topicID) ?? 0) > 0) return
    if (subscriptions.get(topicID)?.kind === 'refused') {
      subscriptions.delete(topicID)
      return
    }
    if (!heldAdmission.has(topicID)) return
    // Disposal still obeys network policy after source admission has closed.
    if (disposed && !(params.networkAllowed?.() ?? true)) return
    const unsubscribe = hub.unsubscribe
    if (unsubscribe == null) return
    // Block new admission until the old unsubscribe settles, including asynchronous hubs.
    const { promise: closing, resolve: settle } = defer<void>()
    subscriptions.set(topicID, { kind: 'asking', admittedBy: 'public', ready: closing })
    heldAdmission.delete(topicID)
    try {
      // Disposed session cleanup requires no source authority after displacement.
      if (!disposed) sourceWire.assertInvocation({ kind: 'receive' })
      await Reflect.apply(unsubscribe, hub, [{ subscriberDID: localDID, topicID }])
    } catch (error) {
      if (!disposed) throw error
      report(`hub failed to unsubscribe public session topic ${topicID}`, error)
    } finally {
      // A failed unsubscribe leaves retention uncached, so the next subscribe asks again.
      if (!disposed && (refcount.get(topicID) ?? 0) > 0) {
        // Keep the closing barrier until any replacement subscription has been answered.
        const demand = demands.get(topicID)
        await startSubscribe(topicID, demand?.options, { public: demand?.public }).ready
      } else subscriptions.delete(topicID)
      settle()
    }
  }

  const subscribeMailbox: HubMux['subscribeMailbox'] = (topicID, options) => {
    if (disposed) throw new PeerDisposedError('mux: subscribe after dispose')
    let asking = retainReference(topicID, options)
    let released = false
    const ready = (async () => {
      while (!disposed) {
        // A synchronous refusal can remove the shared slot before this hold observes it.
        const state = asking ?? subscriptions.get(topicID)
        asking = undefined
        if (state?.kind === 'asking') {
          await state.ready
          if (state.failure != null && options?.retention === state.failure.retention)
            throw state.failure.error
          continue
        }
        if (state?.kind === 'deferred') {
          // Only the peer's resume may restart its deferred internal request.
          const { promise, resolve } = defer<void>()
          resumeWaiters.add(resolve)
          await promise
          continue
        }
        if (state == null) {
          asking = startSubscribe(topicID, options, { public: true })
          continue
        }
        assertSubscribable(topicID)
        const requested = options?.retention
        const held = heldAdmission.get(topicID)?.retention
        // The hub default is unknown. An explicit request could lower it.
        if (requested != null && held !== 'default' && requested > (held ?? -1)) {
          const upgrade = startSubscribe(
            topicID,
            { retention: requested },
            {
              public: true,
              preserveHeld: true,
            },
          )
          await upgrade.ready
          if (upgrade.failure != null) throw upgrade.failure.error
          continue
        }
        return
      }
      throw new PeerDisposedError('mux: subscribe after dispose')
    })()
    return {
      ready,
      release: async () => {
        if (released) return
        released = true
        // Keep this hold through admission so cancellation cannot erase its result or retries.
        await ready.catch(() => {})
        release(topicID)
        await unsubscribeMailboxTopic(topicID)
      },
    }
  }

  const handoff = (topicID: string, listener: InboundListener): void => {
    if (!networkAllowed()) return
    sweepPending(Date.now())
    const handoffs: Array<{ sequenceID: string; entry: PendingAck; message: StoredMessage }> = []
    for (const [sequenceID, entry] of pending) {
      const message = entry.unmatched
      if (message?.topicID !== topicID) continue
      // Claim the whole backlog before callbacks can register another listener.
      entry.unmatched = undefined
      entry.holders.clear()
      entry.holders.add(listener)
      handoffs.push({ sequenceID, entry, message })
    }
    for (const { sequenceID, entry, message } of handoffs) {
      if (disposed || pending.get(sequenceID) !== entry) continue
      try {
        listener(message, () => releaseClaim(sequenceID, listener))
      } catch {
        // listener errors must not break registration
      }
    }
  }

  const onInbound = (
    topicID: string,
    listener: InboundListener,
    options?: HubSubscribeOptions,
  ): (() => void) => {
    let set = listeners.get(topicID)
    if (set == null) {
      set = new Set()
      listeners.set(topicID, set)
    }
    set.add(listener)
    retain(topicID, options)
    handoff(topicID, listener)
    let removed = false
    return () => {
      if (removed) return
      removed = true
      const current = listeners.get(topicID)
      current?.delete(listener)
      if (current != null && current.size === 0) listeners.delete(topicID)
      release(topicID)
      // NOT dropped from any `pending` holder set (unlike `abandonSink`): the delivery-time ack
      // closure keys on `listener` identity and keeps working after unregister, so a caller may
      // still release a claim for a frame it already received.
    }
  }

  let subscription: HubReceiveSubscription | undefined
  let iterator: AsyncIterator<StoredMessage> | undefined

  const pending = new Map<string, PendingAck>()

  const ackUpstream = (position: DeliveryPosition): void => {
    // A hub's ack may be synchronous and throw synchronously, before `Promise.resolve` sees it —
    // so the rejection guard alone is not enough. A throw escaping here reaches the holder's
    // release; on the serialized open-once chain that would skip the next frame's open.
    try {
      void Promise.resolve(subscription?.ack?.(position)).catch(() => {})
    } catch {
      // ignore
    }
  }

  const releaseClaim = (sequenceID: string, holder: Holder): void => {
    const entry = pending.get(sequenceID)
    // Absent: already released by every holder, or swept. A late ack from an expired claim is not
    // honoured — the claim was given up on.
    if (entry == null) return
    entry.holders.delete(holder)
    if (entry.holders.size > 0) return
    pending.delete(sequenceID)
    if (!entry.abandoned) ackUpstream(entry.position)
  }

  /**
   * Abandon a sink's claims when a mailbox consumer closes its subscription (or the mux disposes).
   * Never acks — a closing consumer has not handled what it still holds. Scans `pending` rather
   * than keeping a per-sink `held` set: one pass over a usually-small map, only on close, off the
   * per-message hot path.
   */
  const abandonSink = (sink: Sink): void => {
    sink.close()
    sinks.delete(sink)
    for (const [sequenceID, entry] of pending) {
      if (!entry.holders.delete(sink)) continue
      if (entry.holders.size === 0) pending.delete(sequenceID)
    }
  }

  /**
   * Drop claims older than the TTL, WITHOUT acking — the mirror of `memoryStore.purge`. Swept on
   * inbound messages and listener registration, not on a timer.
   *
   * BREAKS at the first entry within the cutoff instead of scanning the whole map. Relies on
   * `pending` (a `Map`) iterating in insertion order with `claimedAt` non-decreasing — held by the
   * drain's `delete`-then-`set` on a redelivered position, which re-inserts it at the end with a
   * fresh `claimedAt`. Amortised O(1) per message.
   */
  const sweepPending = (now: number): void => {
    const cutoff = now - ackTTLMs
    for (const [sequenceID, entry] of pending) {
      if (entry.claimedAt > cutoff) break
      pending.delete(sequenceID)
    }
  }

  // Reported once, and only for an ending nobody asked for. `dispose` ends the drain too, and a
  // host being told its lane died in response to its own teardown is noise that trains hosts to
  // ignore the notice.
  const reportEnded = (ended: ReceiveLaneEnded): void => {
    laneEnd.abort()
    if (disposed) return
    try {
      onReceiveEnded?.(ended)
    } catch {
      // a host's notice handler must not break the mux
    }
  }
  const resumeWaiters = new Set<() => void>()
  const intakeWaiters = new Set<() => void>()
  const budget = retainedIngress.budget
  const pauseObservation = (): void => {
    if (observationPaused) return
    observationPaused = true
    observationHealth += 1
  }
  const waitForIntake = async (): Promise<void> => {
    if (!disposed && (!networkAllowed() || !budget.available())) {
      pauseObservation()
      while (!disposed && (!networkAllowed() || !budget.available())) {
        const { promise, resolve } = defer<void>()
        intakeWaiters.add(resolve)
        await promise
      }
      observationPaused = false
    }
  }
  const drain = async (iterator: AsyncIterator<StoredMessage>): Promise<void> => {
    while (true) {
      if (!budget.available()) await waitForIntake()
      if (disposed) return
      let result: IteratorResult<StoredMessage>
      try {
        result = await iterator.next()
      } catch (error) {
        receiveEnded = true
        observationHealth += 1
        reportEnded({ error })
        return
      }
      if (result.done) {
        receiveEnded = true
        observationHealth += 1
        reportEnded({})
        return
      }
      const message = result.value
      observe(message, 'push')
      if (!networkAllowed() || !budget.available()) await waitForIntake()
      if (disposed) return
      const now = Date.now()
      sweepPending(now)

      // Snapshotted BEFORE fan-out: a listener that unsubscribes mid-delivery must not be counted
      // as a pending holder of a frame it is still receiving.
      const matchedListeners = [...(listeners.get(message.topicID) ?? [])]

      // A place in THIS recipient's delivery queue, not the topic's log — different sequences, never
      // crossed, so this never reaches a log cursor.
      const position = asDeliveryPosition(message.sequenceID)

      // The drain holds its own claim across the whole fan-out. Without it a synchronously-acking
      // listener (the commit and rendezvous lanes both ack first) could empty the entry and ack
      // upstream before `matchedSinks` is even computed — pushing to a sink after the frame was
      // reported handled, and double-acking when that sink later releases.
      const drainClaim: Holder = Symbol('drain claim')
      const entry: PendingAck = {
        holders: new Set<Holder>([drainClaim, ...matchedListeners]),
        position,
        claimedAt: now,
      }
      // `set` OVERWRITES when the hub redelivers a position with an outstanding claim (a reconnect
      // racing a not-yet-swept claim): benign, since holders and matches are recomputed against
      // current registrations. Deleted before re-set so the refreshed entry moves to the END of the
      // Map — `set` on an existing key keeps its slot, which would leave a newer `claimedAt` at an
      // older position and break `sweepPending`'s ordering. A redelivery also refreshes `claimedAt`,
      // so an aggressively-redelivering hub is bounded by its own cadence, not the TTL.
      pending.delete(message.sequenceID)
      pending.set(message.sequenceID, entry)

      for (const listener of matchedListeners) {
        try {
          listener(message, () => releaseClaim(message.sequenceID, listener))
        } catch {
          // listener errors must not kill the drain
        }
      }

      // Matched AFTER the listener loop: a listener may synchronously create a mailbox sink (the
      // directed-tunnel lazy-accept race) that must still receive the triggering frame.
      const matchedSinks = [...sinks].filter(
        (sink) => sink.topicID == null || sink.topicID === message.topicID,
      )
      for (const sink of matchedSinks) entry.holders.add(sink)

      // Keep unmatched frames for the first topic listener, without acknowledging unread mail.
      if (matchedListeners.length > 0 || matchedSinks.length > 0) {
        releaseClaim(message.sequenceID, drainClaim)
      } else {
        entry.unmatched = message
      }

      for (const sink of matchedSinks) {
        try {
          sink.push(message)
        } catch {
          // A throwing push would escape the IIFE and kill the drain permanently (no more sweeps or
          // acks, no `onReceiveEnded`). Unreachable today — `mailbox.receive`'s push cannot throw —
          // guarded for symmetry with the listener loop.
        }
      }
    }
  }

  const start = (): void => {
    if (disposed || started || !admissionAllowed()) return
    started = true
    subscription = hub.receive({ subscriberDID: localDID })
    iterator = subscription[Symbol.asyncIterator]()
    void drain(iterator)
    for (const wake of resumeWaiters) wake()
    resumeWaiters.clear()
    for (const wake of intakeWaiters) wake()
    intakeWaiters.clear()
  }

  const resume = (): void => {
    if (disposed || !admissionAllowed()) return
    start()
    for (const [topicID, state] of [...subscriptions]) {
      if (state.kind !== 'deferred') continue
      subscriptions.delete(topicID)
      if ((refcount.get(topicID) ?? 0) > 0) startSubscribe(topicID, state.options)
    }
    for (const wake of resumeWaiters) wake()
    resumeWaiters.clear()
    for (const wake of intakeWaiters) wake()
    intakeWaiters.clear()
    for (const [topicID, registered] of listeners) {
      for (const listener of registered) handoff(topicID, listener)
    }
  }

  const bus: BroadcastBus = {
    publish: async ({ topicID, payload }) => {
      // A publish not yet reached: see `publishSuspended`'s note above for why this awaits
      // nothing and what it does NOT cover.
      if (publishSuspended) throw new PeerDisposedError('mux: publish after dispose')
      assertSubscribable(topicID)
      assertFrameFits(payload)
      await invokePublish({ senderDID: localDID, topicID, payload })
    },
    subscribe: ({ topicID, onMessage }) =>
      onInbound(topicID, (message, ack) => onMessage(message.payload, ack)),
  }

  const mailbox: MailboxHub = {
    publish: async (publishParams) => {
      // See `publishSuspended`'s note above.
      if (publishSuspended) throw new PeerDisposedError('mux: publish after dispose')
      assertSubscribable(publishParams.topicID)
      assertFrameFits(publishParams.payload)
      return await invokePublish(publishParams)
    },
    subscribe: ({ subscriberDID: _subscriberDID, topicID }) => {
      retain(topicID)
    },
    unsubscribe: ({ subscriberDID: _subscriberDID, topicID }) => {
      release(topicID)
    },
    receive: ({ subscriberDID: _subscriberDID, ...options }) => receiveMailbox(options),
  }

  const receiveMailbox = (
    options: { topicID?: string },
    policy?: { maxQueueSize: number; onOverflow: () => void },
  ): HubReceiveSubscription => {
    const queue: Array<StoredMessage> = []
    let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
    let closed = false
    let overflowReported = false
    const sink: Sink = {
      push: (message) => {
        if (closed) return
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: message, done: false })
        } else if (policy != null && queue.length >= policy.maxQueueSize) {
          const entry = pending.get(message.sequenceID)
          if (entry != null) {
            entry.abandoned = true
            entry.holders.delete(sink)
            if (entry.holders.size === 0) pending.delete(message.sequenceID)
          }
          if (!overflowReported) {
            overflowReported = true
            policy.onOverflow()
          }
        } else {
          queue.push(message)
        }
      },
      close: () => {
        closed = true
        if (policy != null) {
          // Lane end abandons these claims, so public sinks must not deliver queued messages.
          queue.length = 0
          laneEnd.signal.removeEventListener('abort', remove)
        }
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: undefined as unknown as StoredMessage, done: true })
        }
      },
      // Unscoped, this sink holds every message on every topic — including the ones it discards
      // on topic mismatch, which would then wait out the TTL rather than being acked.
      topicID: options?.topicID,
    }
    // A closing consumer has not handled what it still holds, so its claims are abandoned, not
    // acked. See `abandonSink`.
    const remove = () => abandonSink(sink)
    if (policy != null && laneEnd.signal.aborted) sink.close()
    else {
      sinks.add(sink)
      if (policy != null) laneEnd.signal.addEventListener('abort', remove, { once: true })
    }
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
      // Advertised UNCONDITIONALLY, even when upstream `subscription.ack` is absent (`ackUpstream`
      // then no-ops): releasing this sink's claim does real local work regardless — freeing the
      // holder-set entry so other holders' acks can free the frame.
      ack: (sequenceID) => releaseClaim(sequenceID, sink),
    }
  }

  const publish = async (params: MuxPublishParams): Promise<{ sequenceID: string }> => {
    // See `publishSuspended`'s note above. This is the commit lane's own route to the wire.
    if (publishSuspended) throw new PeerDisposedError('mux: publish after dispose')
    assertSubscribable(params.topicID)
    assertFrameFits(params.payload)
    const result = await Promise.resolve(
      invokePublish(
        {
          senderDID: localDID,
          topicID: params.topicID,
          payload: params.payload,
          ...(params.retain != null ? { retain: params.retain } : {}),
          // `expectedHead: null` is a compare-and-set against an empty topic and must reach
          // the hub; only an ABSENT key means "append unconditionally". Keyed on presence,
          // never on nullness — the first commit of a group's life is exactly the null case.
          ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
          ...(params.publishID != null ? { publishID: params.publishID } : {}),
        },
        params.use,
      ),
    )
    if (params.retain === 'log') assertLogPosition(result.sequenceID)
    return result
  }

  let outstandingAppFetches = 0
  const appRequests = new Set<IntakeRequest>()
  // Two abandoned, uncancellable requests may coexist with the two live app slots.
  const maxUnsettledAppRequests = APP_OUTSTANDING_FETCHES_MAX * 2
  const appFetchAvailable = (reserved = false) =>
    outstandingAppFetches < APP_OUTSTANDING_FETCHES_MAX &&
    appRequests.size < maxUnsettledAppRequests &&
    (reserved || budget.available())
  const appFetchListeners = new Set<() => void>()
  const notifyAvailable = () => {
    if (!disposed && appFetchAvailable()) for (const listener of appFetchListeners) listener()
  }
  let observingFetch = 0
  let budgetAvailable = budget.available()
  const unsubscribeBudget = budget.subscribe(() => {
    if (disposed) return
    const wasAvailable = budgetAvailable
    budgetAvailable = budget.available()
    if (!budgetAvailable) pauseObservation()
    else {
      if (networkAllowed()) observationPaused = false
      for (const wake of intakeWaiters) wake()
      intakeWaiters.clear()
    }
    if (!wasAvailable && budgetAvailable && observingFetch === 0) notifyAvailable()
  })
  const fetchTopic = async (params: MuxFetchTopicParams): Promise<HubFetchTopicResult> => {
    // A fetch of a refused topic would die of `NotSubscribedError` — the SYMPTOM, naming the mux's
    // own failure to subscribe as if it were the caller's mistake. The latched refusal is raised
    // instead, so what reaches the host is the reason.
    let state = subscriptions.get(params.topicID)
    while (!disposed && state?.kind === 'asking') {
      await state.ready
      state = subscriptions.get(params.topicID)
    }
    assertSubscribable(params.topicID)
    const { signal } = params
    if (signal?.aborted) throw signal.reason
    // Only cancellable app pulls consume these slots. Commit fetches remain independent.
    const reserved = params.drainTicket
    if (reserved != null && (signal == null || !reserved.available(budget))) {
      throw new AppFetchBusyError('drain fetch ticket is unavailable')
    }
    if (signal != null && !appFetchAvailable(reserved != null)) {
      throw new AppFetchBusyError('app fetch slots are occupied')
    }
    const ticket =
      signal == null
        ? undefined
        : reserved != null
          ? reserved.claim(budget)
          : budget.reserve(params.limit ?? 100)
    if (ticket === null || (reserved != null && ticket == null))
      throw new AppFetchBusyError('app fetch budget is occupied')
    const tracked = ticket ?? undefined
    let released = signal == null
    const releaseSlot = () => {
      if (released) return
      released = true
      outstandingAppFetches -= 1
    }
    if (signal != null) {
      outstandingAppFetches += 1
      if (tracked != null) appRequests.add(tracked)
    }
    let underlying: Promise<HubFetchTopicResult> | undefined
    let observedResponse = false
    const request = (async () => {
      try {
        if (tracked != null) params.onLimit?.(tracked.limit)
        underlying = invokeFetch({
          subscriberDID: localDID,
          topicID: params.topicID,
          ...(params.after != null ? { after: params.after } : {}),
          ...(tracked != null
            ? { limit: tracked.limit }
            : params.limit != null
              ? { limit: params.limit }
              : {}),
        })
        const result = await underlying
        observingFetch += 1
        observedResponse = true
        try {
          // Claimed traversal tickets retain the raw response before any debt can retire.
          reserved?.observe(result)
        } finally {
          if (observers.size > 0) {
            for (const message of result.messages) {
              observe(message, 'fetch')
              // Observers charge relevant occurrences before their request debt is retired.
              if (message.payload instanceof Uint8Array)
                tracked?.observed(message.payload.byteLength)
            }
          }
        }
        return result
      } finally {
        if (signal != null) {
          if (tracked != null) appRequests.delete(tracked)
          releaseSlot()
          // Keep capacity notifications behind the complete raw response observation.
          observingFetch += 1
          tracked?.release(0)
          observingFetch -= 1
        }
        if (observedResponse) observingFetch -= 1
        if (signal != null) notifyAvailable()
      }
    })()
    let abort: (() => void) | undefined
    let result: HubFetchTopicResult
    try {
      result =
        signal == null
          ? await request
          : await Promise.race([
              request,
              new Promise<never>((_resolve, reject) => {
                abort = () => {
                  releaseSlot()
                  try {
                    if (
                      underlying != null &&
                      'abort' in underlying &&
                      typeof underlying.abort === 'function'
                    )
                      underlying.abort(signal.reason)
                  } catch {
                    // Cancellation may fail. The unsettled-request bound still applies.
                  }
                  notifyAvailable()
                  reject(signal.reason)
                }
                signal.addEventListener('abort', abort, { once: true })
                if (signal.aborted) abort()
              }),
            ])
    } finally {
      if (abort != null) signal?.removeEventListener('abort', abort)
    }
    // A hub may ignore the requested limit. Bound inspection before validating entries.
    const limit = tracked?.limit ?? params.limit
    const messages = limit == null ? result.messages : result.messages.slice(0, limit)
    for (const message of messages) assertLogPosition(message.sequenceID)
    if (result.head !== null) assertLogPosition(result.head)
    if (result.oldest !== null) assertLogPosition(result.oldest)
    return { ...result, messages }
  }

  if (!params.deferredStart) start()

  return {
    retainedIngress: () => retainedIngress,
    observeIngress: (observer) => {
      observers.add(observer)
      return () => {
        observers.delete(observer)
      }
    },
    observationHealth: () => observationHealth,
    observing: () =>
      started && !disposed && !receiveEnded && !observationPaused && !observationFailed,
    unmatchedPending: () => {
      const messages: Array<StoredMessage> = []
      for (const entry of pending.values()) {
        if (entry.unmatched != null) messages.push(entry.unmatched)
      }
      return messages
    },
    start,
    resume,
    bus,
    mailbox,
    events,
    laneEnded: laneEnd.signal,
    subscribeMailbox,
    receiveMailbox: ({ topicID, ...policy }) => receiveMailbox({ topicID }, policy),
    publish,
    retainTopic: (topicID, options) => {
      retain(topicID, options)
    },
    rearmTopic,
    rearmRefusedTopics,
    fetchTopic,
    outstandingAppRequests: () =>
      [...appRequests].map(({ limit, settled }) => Object.freeze({ limit, settled })),
    onAppFetchAvailable: (listener) => {
      if (disposed) return () => {}
      appFetchListeners.add(listener)
      // Capacity may return between the busy rejection and the caller subscribing.
      queueMicrotask(() => {
        if (!disposed && appFetchListeners.has(listener) && appFetchAvailable()) {
          listener()
        }
      })
      return () => {
        appFetchListeners.delete(listener)
      }
    },
    onInbound,
    suspendPublishing: (): void => {
      publishSuspended = true
    },
    dispose: () => {
      if (disposePromise != null) return disposePromise
      disposed = true
      observationHealth += 1
      laneEnd.abort()
      appFetchListeners.clear()
      unsubscribeBudget()
      for (const wake of resumeWaiters) wake()
      resumeWaiters.clear()
      for (const wake of intakeWaiters) wake()
      intakeWaiters.clear()
      // Belt-and-suspenders: `peer.dispose()` already calls `suspendPublishing()` before this
      // runs, but a caller of THIS `dispose()` directly (every test file that builds a mux
      // standalone) gets the same guarantee. Idempotency stays keyed on `disposePromise` (the
      // guard above), not this flag.
      publishSuspended = true
      disposePromise = (async () => {
        // Before anything else: a retry sleeping out its backoff is work already abandoned, and
        // every path it could wake into checks `disposed` and returns.
        for (const wake of [...sleeping]) wake()
        // Cleared without acking (the same abandon as `abandonSink`/`sweepPending`), before closing
        // sinks so their per-sink scans have nothing left to find.
        pending.clear()
        for (const sink of [...sinks]) {
          sink.close()
          sinks.delete(sink)
        }
        // Peer topics retain unread mail; public-only session topics end with this mux.
        refcount.clear()
        demands.clear()
        listeners.clear()
        // Fire-and-forget: awaiting `return()` deadlocks on the real wire hub, where it waits behind
        // the drain loop's in-flight `next()` that never settles during teardown. Post-dispose writes
        // are already blocked by the `publishSuspended` guards, so the close need not be awaited.
        // No-op catch keeps a late rejection off the unhandled-rejection path.
        const closed = iterator?.return?.()
        if (closed != null) void Promise.resolve(closed).catch(() => {})
        // An evicted connection may never answer unsubscribe. Each call reports its own failure.
        for (const topicID of [...heldAdmission.keys()]) void unsubscribeMailboxTopic(topicID)
      })()
      return disposePromise
    },
  }
}
