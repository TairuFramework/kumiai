import { type ChannelCall, type Client, RequestError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import {
  type HubProtocol,
  hubErrorFromCode,
  RateLimitedError,
  RetentionExceededError,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import type {
  HubBaseSubscribeParams,
  HubBaseUnsubscribeParams,
  HubFetchTopicParams,
  HubFetchTopicResult,
  HubPublishParams,
  HubReceiveSubscription,
  HubSubscribeOptions,
  LogHub,
  MailboxHub,
  MailboxHubEvent,
  MailboxHubEvents,
} from '@kumiai/hub-tunnel'
import { fromB64, toB64 } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { AckBatch, abortableSleep, computeBackoff } from './ack-backoff.js'
import { createRequestPacer, HUB_REQUEST_PACE, type RequestPacer } from './request-pacer.js'

export type CreateHubLikeParams = {
  runtime: Runtime
  /**
   * Builds a fresh `Client<HubProtocol>` bound to one hub URL + device identity.
   * Called once on the first connect and again on every reconnect. Injected
   * rather than constructed here so the adapter is testable against a fake
   * client without standing up HTTP. The signal is the adapter's own: a factory
   * that reaches the network (hub discovery) must abandon it on dispose, or
   * teardown waits out a request to a hub that is not answering.
   */
  createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  /** Authenticated DID of this device — drains receive and stamps publishes. */
  localDID: string
  /**
   * Called when the hub refused a request with `ACCESS_DENIED`, awaited before
   * the reconnect backoff so anything it corrects is in place for the next dial.
   * That code conflates a refused audience with a refused caller, so which one it
   * was is the handler's to work out, not the adapter's.
   */
  onAccessDenied?: () => Promise<void>
  logger?: Logger
  ackFlushMs?: number
  ackFlushMax?: number
  backoffBaseMs?: number
  backoffMaxMs?: number
  backoffJitter?: number
  /**
   * Paces every request the hub counts against this device's DID: publish, subscribe and
   * unsubscribe. Defaults to {@link HUB_REQUEST_PACE}.
   */
  pacer?: RequestPacer
}

// Retries of a request the hub refused as rate-limited, waiting 0.5 s, 1 s, then 2 s: well inside a
// sync session's idle timeout, and long enough for the hub's per-DID bucket to refill.
const RATE_LIMITED_RETRIES = 3
const RATE_LIMITED_RETRY_MS = 500
const DEFAULT_ACK_FLUSH_MS = 500
const DEFAULT_ACK_FLUSH_MAX = 10
// Unsent acks kept for the next connection; past this the hub's redelivery is the fallback.
const MAX_UNSENT_ACKS = 4096
// How long a dispose waits for its last ack batch before aborting the client.
const DISPOSE_ACK_FLUSH_TIMEOUT_MS = 1000
const DEFAULT_BACKOFF_BASE_MS = 1000
// Half a minute, not a minute. This is the longest a device sits doing nothing
// after a hub comes back — and on a phone the person is usually watching, so a
// ceiling they can wait out beats one that saves a few dials. `retryNow` exists
// for when even this is too long.
const DEFAULT_BACKOFF_MAX_MS = 30000
const DEFAULT_BACKOFF_JITTER = 0.25
// How long an open waits for subscribes the previous client's dispose should
// have aborted. One base reconnect delay: a client that has not aborted them by
// then is not going to, and the reconnect it is holding back is paced by the
// same delay.
const INTERRUPTED_SUBSCRIBE_WAIT_MS = DEFAULT_BACKOFF_BASE_MS

const DISPOSED_SENTINEL = Symbol('disposed')

// The wire shape pushed by the hub over `hub/receive`: `payload` is a base64
// string on the wire, decoded to bytes before it reaches a consumer.
type HubReceiveMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: string
  // Present iff the frame is log-class. `sequenceID` above names a place in THIS
  // device's delivery queue — a different sequence, which the recipient cannot
  // translate into a log position, so the hub reports it or nobody can.
  logPosition?: string
}

/**
 * Rebuild a named hub error from the wire code its reply carried, so callers
 * branch on the class: a lost compare-and-set is rebased and retried, a retention
 * refusal never is. A transport failure carries no hub code and passes through
 * untouched — that distinction is the point.
 */
function asHubError(error: unknown): unknown {
  if (error instanceof RequestError) {
    return hubErrorFromCode({ code: error.code, message: error.message }) ?? error
  }
  return error
}

function rethrowHubError(error: unknown): never {
  throw asHubError(error)
}

/**
 * The hub answered — with a result or with a refusal. Either way it is reachable,
 * which is the only thing this predicate is asked about. A transport failure
 * carries no reply and answers `false`.
 */
function hubAnswered(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled' || result.reason instanceof RequestError
}

/**
 * Permanent means the hub ANSWERED, not that the call failed: a retention above the
 * operator's cap is a settled fact about the request, and no reconnect changes it.
 * Anything else — a dropped socket, a hub mid-restart — is transient, because the
 * cost of retrying a settled refusal is a busy loop while the cost of not retrying a
 * transient one is a peer that never comes back.
 *
 * Mirrors `isPermanentSubscribeFailure` in `@kumiai/rpc`'s hub mux, which is internal
 * to that package. Name as well as instance, for the same reason it gives: a host
 * bundling two copies of hub-protocol would break `instanceof` alone and silently turn
 * a permanent refusal back into a retry loop.
 */
function isPermanentSubscribeFailure(error: unknown): boolean {
  return (
    error instanceof RetentionExceededError ||
    (error instanceof Error && error.name === 'RetentionExceededError')
  )
}

/**
 * The hub answered "no" on authorization. Keyed on the code, never the message:
 * a misaddressed token and a caller outside the allowlist arrive under the same
 * code with different text, and the text is not part of the wire contract.
 */
function isAccessDenied(error: unknown): boolean {
  return error instanceof RequestError && error.code === ErrorCodes.ACCESS_DENIED
}

type ReceiveChannel = ChannelCall<HubReceiveMessage, { ack: Array<string> }, Record<string, never>>

type DoneResult = IteratorResult<StoredMessage>

/** What a subscriber may narrow its own drain to, beyond its DID. */
export type DeviceHubReceiveOptions = {
  /**
   * Deliver only frames the hub attested as sent by this DID.
   *
   * The narrowing happens on the fan-out, before anything is queued and long
   * before anything is decrypted, which is what a directed session needs: MLS
   * consumes a per-sender ratchet generation on open, so a session that opens a
   * frame belonging to another has DESTROYED it — the session it was for waits
   * out its idle timeout with nothing raised anywhere.
   */
  senderDID?: string
  /**
   * Deliver only frames published to this topic.
   *
   * The tunnel transport already asks for this (`hub.receive({ subscriberDID: localDID,
   * topicID: receiveTopicID })`), and until it was honoured here the request
   * went nowhere. It has to be applied on the fan-out for the same reason
   * `senderDID` does: the encrypting transport decrypts a frame before the
   * topic demux one layer in ever sees it, so a sink handed another lane's
   * frame has consumed a ratchet generation and destroyed it.
   */
  topicID?: string
}

export type DeviceHubReceiveParams = { subscriberDID: string } & DeviceHubReceiveOptions

/**
 * The device hub as this package uses it: a `MailboxHub` whose `receive` also
 * takes {@link DeviceHubReceiveOptions}. Declared because the tunnel transport
 * takes the narrower `MailboxHub`, so a caller that needs a filtered drain has
 * to hold this type to ask for one.
 */
export type DeviceHub = MailboxHub & {
  receive: (params: DeviceHubReceiveParams) => HubReceiveSubscription
}

/**
 * The reconnecting adapter itself, as its owner holds it: a hub, plus the two
 * things only whoever built the connection can do — retry it now, and close it.
 * Kept off {@link DeviceHub} because that is the surface a tunnel session
 * consumes, and a session has no connection of its own to retry.
 */
export type ReconnectingDeviceHub = LogHub &
  DeviceHub & {
    /** Try the hub now rather than when the backoff says so. */
    retryNow: () => Promise<boolean>
    dispose: () => Promise<void>
  }

/**
 * One independent receive subscriber. The underlying single hub/receive drain
 * fans every decoded message to every active sink; each sink buffers in its own
 * queue and parks a single waiter when drained. Sinks are long-lived across
 * reconnects — only the draining channel is swapped, never the sinks.
 *
 * A sink filters by sender and by topic, and both have to happen here rather
 * than in a wrapper around the iterator. A sink parks exactly one waiter, so a
 * layer that filters by calling `next()` on its behalf takes that slot from the
 * consumer — which is why an iterator-wrapping view starves a directed session
 * even when it drops nothing.
 *
 * A subscriber that asks for neither still gets everything: the group-peer mux
 * calls `receive(localDID)` unscoped and demuxes topics itself, after the frames
 * it holds have been decrypted for it. A directed tunnel cannot, which is what
 * both filters exist for.
 */
class ReceiveSink {
  #queue: Array<StoredMessage> = []
  #waiter: ((result: DoneResult) => void) | null = null
  #stopped = false
  #senderDID: string | undefined
  #topicID: string | undefined

  constructor(options?: DeviceHubReceiveOptions) {
    // Canonicalize the scope so a peer:4 sender attested by its long form (an
    // embed-long-form hub client) still matches its short-form route DID.
    this.#senderDID = options?.senderDID == null ? undefined : normalizeDID(options.senderDID)
    this.#topicID = options?.topicID
  }

  push(message: StoredMessage): void {
    if (this.#stopped) {
      return
    }
    if (this.#senderDID != null && normalizeDID(message.senderDID) !== this.#senderDID) {
      return
    }
    if (this.#topicID != null && message.topicID !== this.#topicID) {
      return
    }
    const waiter = this.#waiter
    if (waiter != null) {
      this.#waiter = null
      waiter({ value: message, done: false })
      return
    }
    this.#queue.push(message)
  }

  next(): Promise<DoneResult> {
    if (this.#queue.length > 0) {
      const value = this.#queue.shift() as StoredMessage
      return Promise.resolve({ value, done: false })
    }
    if (this.#stopped) {
      return Promise.resolve({ value: undefined, done: true })
    }
    return new Promise<DoneResult>((resolve) => {
      this.#waiter = resolve
    })
  }

  // Ends this sink only. Resolves a parked waiter as done and drops any buffer;
  // the shared drain + connection keep running for the remaining sinks.
  stop(): void {
    if (this.#stopped) {
      return
    }
    this.#stopped = true
    this.#queue = []
    const waiter = this.#waiter
    if (waiter != null) {
      this.#waiter = null
      waiter({ value: undefined, done: true })
    }
  }
}

/**
 * A single reconnecting `HubLike` over one `Client<HubProtocol>`, one per
 * (deviceDID, hubURL). It does NOT demultiplex topics or hold per-group
 * mutexes — group-rpc's `createHubMux` already fans the single `hub.receive`
 * drain across topics and refcounts subscribe/unsubscribe on top of this view.
 *
 * Connection is established lazily on the first `publish` / `subscribe` /
 * `receive`. A mux calls `receive(localDID)` once at construction and
 * `subscribe(localDID, topicID)` as topics are retained, so the first of those
 * brings the client + `hub/receive` channel up.
 *
 * `receive()` may be called more than once: one device runs one GroupPeer per
 * group plus directed sync transports, and the hub delivers each message to a
 * DID exactly once, so there must be exactly one underlying `hub/receive` drain
 * per device DID, demultiplexed client-side by topic. Each `receive()` returns
 * its own independent subscription (sink); the single drain fans every decoded
 * message to every active sink. Sinks are long-lived across reconnects while
 * only the underlying channel is swapped, so every iterable keeps yielding
 * through transport drops. Acks are deduped so the hub is acked at most once per
 * sequenceID regardless of how many sinks ack it.
 */
class HubLikeAdapter {
  #createClient: (signal: AbortSignal) => Client<HubProtocol> | Promise<Client<HubProtocol>>
  #localDID: string
  #onAccessDenied?: () => Promise<void>
  #logger?: Logger
  #ackFlushMs: number
  #ackFlushMax: number
  #backoffBaseMs: number
  #backoffMaxMs: number
  #backoffJitter: number

  #client: Client<HubProtocol> | null = null
  #channel: ReceiveChannel | null = null
  // Why the current `hub/receive` call ended, when it ended by being refused.
  #channelFailure: unknown = null
  #ackBatch: AckBatch | null = null
  #receiveTask: Promise<void> | null = null
  #controller = new AbortController()
  // Refcounted, not a set: one device drain is shared by the group peer's mux
  // and by every tunnel session, and several of them hold the same topic at
  // once. Dropping the topic on the first unsubscribe deafens every other
  // holder, and the hub has no way to tell them.
  #activeTopics = new Map<string, number>()
  // Durable subscriptions outlive transports. Failed or offline releases retry
  // once on the next recovery; every wire operation shares the topic chain.
  #pendingRemovals = new Map<
    string,
    { generation?: string; failedClient?: Client<HubProtocol>; error?: unknown }
  >()
  #topicGenerations = new Map<string, string>()
  #topicOperations = new Map<string, Promise<void>>()
  // Subscribes still waiting on a reply, each settling only after it has updated
  // `#activeTopics`. A dispose interrupts them, and an open waits for that before
  // reading the topics it re-issues.
  #pendingSubscribes = new Set<Promise<void>>()
  // Holders whose subscribe is on the wire, unanswered: `#activeTopics` counts a holder only once
  // the hub accepts it. A release must not tell the hub to forget a topic one of them is taking.
  #subscribingTopics = new Map<string, number>()
  #reconnectAttempt = 0
  // Operations wait for recovery. Subscribe declarations are retained until
  // the fresh-client cutover, then await their own online acceptance.
  #reconnectGate: Promise<void> | null = null
  #recoveryClient: Client<HubProtocol> | null = null
  // True for the duration of one #openInner, on either the first-connect or the
  // reconnect path — the mutual exclusion #scheduleReconnect enforces.
  #opening = false
  // A reconnect asked for while one was already in flight, replayed once it ends.
  #reconnectPending = false
  // Cuts the current backoff sleep short. Non-null only while the loop is
  // sleeping, which is also the only time cutting it short means anything.
  #wakeReconnect: (() => void) | null = null
  // Callers of `retryNow` waiting to hear how the next attempt went.
  #attemptWaiters: Array<(connected: boolean) => void> = []
  #opened = false
  // Whether the CURRENT connection has evidence behind it: something the hub
  // answered, or a frame it delivered. Building a client and creating a channel
  // prove nothing — an HTTP client does no I/O until it writes — so an open with
  // no evidence must not reset the backoff, or an unreachable hub is redialled at
  // the base delay for as long as the app runs.
  #proven = false
  #openPromise: Promise<void> | null = null
  #disposed = false

  // Fan-out receive: one underlying hub/receive drain feeds N independent
  // subscriber sinks (group-peer muxes + sync transports share one device DID
  // drain). Each sink owns its queue + waiter; sinks survive reconnects, only
  // the draining channel is replaced.
  #sinks = new Set<ReceiveSink>()
  // Ack dedupe: ack the hub at most once per sequenceID across all sinks. Holds
  // sequenceIDs fed to the current AckBatch but not yet flushed; pruned when the
  // batch flushes (see the send wrapper in #openInner) and cleared whenever the
  // AckBatch is reset on reconnect/dispose so redelivered messages can re-ack.
  // Bounded by the in-flight (unflushed) ack count.
  #ackedPending = new Set<string>()
  // Acks the hub never received: pending when a connection ended, or in a send that failed. A frame
  // left unacked is redelivered, and MLS cannot open a frame twice, so they go out first on the
  // next connection. Oldest dropped past the bound.
  #unsentAcks = new Set<string>()
  #pacer: RequestPacer

  #runtime: Runtime

  constructor(params: CreateHubLikeParams) {
    this.#runtime = params.runtime
    this.#createClient = params.createClient
    this.#localDID = params.localDID
    this.#onAccessDenied = params.onAccessDenied
    this.#logger = params.logger
    this.#ackFlushMs = params.ackFlushMs ?? DEFAULT_ACK_FLUSH_MS
    this.#ackFlushMax = params.ackFlushMax ?? DEFAULT_ACK_FLUSH_MAX
    this.#backoffBaseMs = params.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.#backoffMaxMs = params.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.#backoffJitter = params.backoffJitter ?? DEFAULT_BACKOFF_JITTER
    this.#pacer =
      params.pacer ??
      createRequestPacer({ ...HUB_REQUEST_PACE, monotonicNow: params.runtime.monotonicNow })
  }

  // --- lifecycle events ---

  #events = new EventEmitter<{ status: MailboxHubEvent }>()

  get events(): MailboxHubEvents {
    return this.#events
  }

  // Subscriber rejections must never break the state machine: emit awaits all
  // listeners and swallows (logs) any that throw, mirroring the older
  // hub-connection lifecycle dispatch.
  async #emit(event: MailboxHubEvent): Promise<void> {
    try {
      await this.#events.emit('status', event)
    } catch (error) {
      this.#logger?.warn('hub-like lifecycle subscriber threw', {
        type: event.type,
        error,
      })
    }
  }

  // --- connection setup ---

  #ensureOpen(): Promise<void> {
    if (this.#opened) {
      return Promise.resolve()
    }
    if (this.#openPromise != null) {
      return this.#openPromise
    }
    const promise = this.#openInner()
      .then(async () => {
        this.#opened = true
        await this.#emit({ type: 'connected' })
        this.#startRemovalFlush()
        // The channel this open built ended while it was still being built, so
        // the connection now reported is already dead. Nothing else retries it:
        // its drain asked while the open held the exclusion.
        this.#replayPendingReconnect()
      })
      .catch((error) => {
        // Allow a later call to retry the first connect.
        this.#openPromise = null
        // And retry it without one. The reconnect loop otherwise only ever
        // starts from the receive loop's tail, which requires a channel to have
        // existed — so a device whose FIRST connect fails has no drain and
        // nothing retrying. A passive co-member booted during a hub outage is
        // that device: it never publishes, so nothing re-attempts the open on
        // its behalf, and the bug hides behind any device that also writes.
        this.#scheduleReconnect()
        throw error
      })
    this.#openPromise = promise
    return promise
  }

  async #openInner(): Promise<void> {
    this.#opening = true
    // Any reconnect asked for before this attempt is answered BY this attempt;
    // only a request raised from here on outlives it.
    this.#reconnectPending = false
    try {
      await this.#openConnection()
    } finally {
      this.#opening = false
    }
  }

  async #openConnection(): Promise<void> {
    // On the reconnect path dispose the prior client so its transport is freed
    // before a fresh one is acquired. dispose is idempotent.
    const previous = this.#client
    this.#client = null
    this.#recoveryClient = null
    this.#proven = false
    // Detach BEFORE the dispose: disposing a live client ends its drain, and a
    // drain that still reads as current schedules a reconnect against the
    // connection replacing it.
    this.#channel = null
    if (previous != null) {
      try {
        await previous.dispose()
      } catch (error) {
        this.#logger?.debug('hub-like previous client dispose failed', { error })
      }
    }

    // A subscribe the dispose above interrupted records its topic for the next
    // connection, and the topics are read below. Its interruption can surface
    // turns after the dispose returns. Bounded, so a client that never aborts
    // cannot hold the reconnect back.
    if (this.#pendingSubscribes.size > 0) {
      let timer: ReturnType<typeof setTimeout> | undefined
      await Promise.race([
        Promise.all(this.#pendingSubscribes),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, INTERRUPTED_SUBSCRIBE_WAIT_MS)
        }),
      ])
      clearTimeout(timer)
    }

    const client = await this.#createClient(this.#controller.signal)
    if (this.#disposed) {
      // Disposed while the factory ran: adopting this client would hand the
      // adapter a live connection nothing will ever close.
      await client.dispose().catch(() => {})
      throw new Error('hub-like adapter disposed')
    }
    this.#client = client
    const channel = client.createChannel('hub/v1/receive', {
      param: {},
      signal: this.#controller.signal,
    }) as ReceiveChannel
    this.#channel = channel
    // The channel call is a promise; swallow its rejection so an aborted /
    // dropped channel never surfaces as an unhandled rejection — and keep the
    // reason, because a refusal is visible ONLY here: an error reply rejects the
    // call and closes the readable, so the drain below sees a clean end. The
    // rejection and the close race, so the drain re-awaits this call before
    // classifying the end (see `#runReceiveLoop`) rather than assuming the
    // rejection has already landed here.
    this.#channelFailure = null
    void channel.catch((error) => {
      this.#channelFailure = error
    })
    // A fresh AckBatch means the prior batch's pending acks (if any) were
    // dropped without flushing; clear the dedupe set so the hub's redelivered
    // messages can be acked again on this connection.
    this.#ackedPending.clear()
    const ackBatch = new AckBatch({
      flushMs: this.#ackFlushMs,
      flushMax: this.#ackFlushMax,
      send: async (ids) => {
        try {
          await channel.send({ ack: ids })
          // A successful retry must not survive in the carry-over set.
          for (const id of ids) {
            this.#unsentAcks.delete(id)
          }
        } catch (error) {
          this.#keepUnsentAcks(ids)
          throw error
        } finally {
          // Forget flushed sequenceIDs so the dedupe set stays bounded; a future
          // redelivery (after reconnect) is then free to ack again.
          for (const id of ids) {
            this.#ackedPending.delete(id)
          }
        }
      },
      logger: this.#logger,
    })
    this.#ackBatch = ackBatch
    if (this.#unsentAcks.size > 0) {
      const carried = [...this.#unsentAcks]
      this.#unsentAcks.clear()
      for (const id of carried) {
        this.#ackedPending.add(id)
        ackBatch.add(id)
      }
      void ackBatch.flush()
    }
    this.#receiveTask = this.#runReceiveLoop(client, channel).catch((error) => {
      this.#logger?.debug('hub-like receive task tail error', { error })
    })

    // Recover a fixed snapshot, then capture declarations made during its await.
    const topics = [...this.#activeTopics.keys()]
    const attempted = new Set<string>()
    const results = await Promise.allSettled(
      topics.map((topicID) =>
        this.#queueTopic(topicID, () =>
          this.#paced(async () => {
            if (this.#activeTopics.has(topicID)) {
              attempted.add(topicID)
              await this.#subscribeTopic(topicID)
            }
          }),
        ),
      ),
    )
    // From this synchronous cutover, new subscribes await their own acceptance
    // on the fresh client. They cannot extend recovery's fixed second snapshot.
    this.#recoveryClient =
      this.#reconnectGate != null && this.#channel === channel && !this.#disposed ? client : null
    const declared = [...this.#activeTopics.keys()].filter((topicID) => !attempted.has(topicID))
    topics.push(...declared)
    results.push(
      ...(await Promise.allSettled(
        declared.map((topicID) =>
          this.#queueTopic(topicID, () =>
            this.#paced(async () => {
              if (this.#activeTopics.has(topicID)) {
                await this.#subscribeTopic(topicID)
              }
            }),
          ),
        ),
      )),
    )
    if (topics.length === 0) return
    // Not one of them reached the hub, so this connection is a socket to nowhere.
    // Reporting it open is what used to make an unreachable hub cost a full
    // connect cycle per base delay: every listener acts on `connected`, every
    // publish that follows fails, and the drain dies a moment later asking for the
    // next one. A refusal is NOT this case — the hub answered, which is all the
    // open needs to know.
    if (!results.some(hubAnswered)) {
      const [first] = results as Array<PromiseRejectedResult>
      // One line, at debug: this is the hub being away, which the reconnect below
      // reports once. Warning per topic here is how an unreachable hub used to
      // cost a warning per topic per attempt.
      this.#logger?.debug('hub-like open reached no hub', { topics: topics.length })
      throw first?.reason ?? new Error('hub did not answer any subscribe')
    }
    // Only a subscribe the hub took proves the device is back. A hub refusing them
    // all (a stale audience, a revoked device) answered, but resetting the backoff
    // on that redials it at the base delay for as long as the refusal lasts.
    if (results.some((result) => result.status === 'fulfilled')) {
      this.#proven = true
    }
    const failed: Array<string> = []
    for (const [i, result] of results.entries()) {
      if (result.status !== 'rejected') {
        continue
      }
      const topicID = topics[i]
      if (topicID == null) {
        continue
      }
      const error = asHubError(result.reason)
      this.#logger?.warn('hub-like re-subscribe failed', {
        topicID,
        // An abort carries its reason on the signal, and React Native's
        // AbortController polyfill has no `reason` — so a torn-down client
        // rejects with `undefined` and the log says only that it was torn down.
        error: error ?? 'aborted (no reason)',
      })
      if (isPermanentSubscribeFailure(error)) {
        // Same rule `subscribe` applies: a settled refusal must stop being asked,
        // or every reconnect for the device's life re-issues it.
        this.#activeTopics.delete(topicID)
      } else {
        failed.push(topicID)
      }
    }
    if (failed.length > 0) {
      // Nothing re-issues these until the next drop, and a connection can stay up
      // for hours — so leaving it here is a device that reports itself connected
      // and receives nothing on those topics. Retried on the live connection
      // rather than by cycling it: publish and subscribe wait on the reconnect
      // gate, so a device whose subscribes the hub keeps refusing would go from
      // deaf to wedged.
      void this.#retryTopics(client, failed)
    }
  }

  /**
   * Re-issue subscribes the open could not land, on the connection that failed
   * them, until they land or that connection is gone. Bounded by the client: a
   * drop ends this lane, and the reconnect's own re-subscribe takes over.
   */
  async #retryTopics(client: Client<HubProtocol>, topics: Array<string>): Promise<void> {
    let pending = topics
    let attempt = 0
    while (pending.length > 0 && this.#client === client && !this.#disposed) {
      try {
        await abortableSleep(
          computeBackoff({
            attempt: attempt++,
            base: this.#backoffBaseMs,
            max: this.#backoffMaxMs,
            jitter: this.#backoffJitter,
            getRandomValues: this.#runtime.getRandomValues,
          }),
          this.#controller.signal,
        )
      } catch {
        return
      }
      if (this.#client !== client || this.#disposed) {
        return
      }
      const results = await Promise.allSettled(
        pending.map((topicID) =>
          this.#queueTopic(topicID, () =>
            this.#paced(async () => {
              if (this.#activeTopics.has(topicID)) {
                await this.#subscribeTopic(topicID)
              }
            }),
          ),
        ),
      )
      const stillFailing: Array<string> = []
      for (const [i, result] of results.entries()) {
        const topicID = pending[i]
        if (topicID == null || result.status !== 'rejected') {
          continue
        }
        if (isPermanentSubscribeFailure(asHubError(result.reason))) {
          this.#activeTopics.delete(topicID)
        } else if (this.#activeTopics.has(topicID)) {
          stillFailing.push(topicID)
        }
        // A topic no longer registered was unsubscribed while this lane ran; it
        // is dropped by falling through both branches.
      }
      pending = stillFailing
    }
    if (pending.length === 0) {
      this.#logger?.debug('hub-like re-subscribe recovered', { topics: topics.length })
    }
  }

  async #runReceiveLoop(client: Client<HubProtocol>, channel: ReceiveChannel): Promise<void> {
    const reader = channel.readable.getReader()
    let caughtError: unknown = null
    try {
      while (!this.#controller.signal.aborted) {
        const readPromise = reader.read()
        const disposedPromise = client.disposed.then(() => DISPOSED_SENTINEL)
        const raceResult = await Promise.race([readPromise, disposedPromise])
        if (typeof raceResult === 'symbol') {
          break
        }
        const { done, value } = raceResult
        if (done) {
          break
        }
        this.#pushMessage({
          sequenceID: value.sequenceID,
          senderDID: value.senderDID,
          topicID: value.topicID,
          payload: fromB64(value.payload),
          // Spread, never assigned: `logPosition: undefined` is a present key, and a
          // consumer told the frame HAS a position reads a falsy one and moves its
          // durable cursor there — past every log frame below it.
          ...(value.logPosition != null ? { logPosition: value.logPosition } : {}),
        })
        // A successful read indicates a healthy connection.
        this.#proven = true
        this.#reconnectAttempt = 0
      }
    } catch (error) {
      caughtError = error
      this.#logger?.warn('hub-like receive loop error', { error })
    } finally {
      try {
        reader.releaseLock()
      } catch {
        // ignore
      }
    }
    // A superseded drain is not a disconnect: its channel was replaced by a live
    // one, and reporting it would emit `disconnected` over a healthy connection
    // and ask for a reconnect that tears that connection down — whose own drain
    // would then ask again. Unreachable while `#scheduleReconnect`'s exclusion
    // holds (only a dispose replaces a live client, and that skips this branch);
    // kept because the failure it prevents is an endless reconnect, not a bug
    // report.
    const superseded = this.#channel !== channel
    if (!this.#controller.signal.aborted && !this.#disposed && !superseded) {
      this.#recoveryClient = null
      // The client is dead from here on. Hold the reconnect gate before the first
      // await so nothing is sent on it while the end is classified and handled:
      // after a refusal, a publish would sign the refused audience and be
      // refused in turn. A gate already up belongs to an open in flight, and
      // already holds every caller.
      let releaseHold: () => void = () => {}
      const hold =
        this.#reconnectGate == null
          ? new Promise<void>((resolve) => {
              releaseHold = resolve
            })
          : null
      if (hold != null) this.#reconnectGate = hold
      try {
        await this.#handleChannelEnd(channel, caughtError)
      } finally {
        // Released and replaced in one turn: the loop raises its own gate as it
        // starts, so a waiter resuming on the hold finds that one.
        if (hold != null && this.#reconnectGate === hold) this.#reconnectGate = null
        releaseHold()
        this.#scheduleReconnect()
      }
    }
  }

  async #handleChannelEnd(channel: ReceiveChannel, caughtError: unknown): Promise<void> {
    // A refused channel rejects its call promise AND closes its readable. The
    // drain sees the close first, so the rejection may not have propagated to
    // `#channelFailure` yet — awaiting the call here settles it before we read
    // it. Without this, the refusal that reached the drain as a clean end is
    // classified as a plain disconnect, `onAccessDenied` never fires, and a
    // stale hub audience is never refreshed.
    if (caughtError == null && this.#channelFailure == null) {
      await channel.catch(() => {})
    }
    const refusal = caughtError ?? this.#channelFailure
    const reason =
      refusal instanceof Error && refusal.message ? refusal.message : 'receive loop ended'
    this.#logger?.debug('hub-like receive loop ended, scheduling reconnect', { reason })
    // Every connection opens this drain, so a refusal always reaches here.
    // Awaited before the reconnect is scheduled: the handler may correct the
    // audience the next dial signs with.
    if (this.#onAccessDenied != null && isAccessDenied(refusal)) {
      try {
        await this.#onAccessDenied()
      } catch (error) {
        this.#logger?.warn('hub-like access-denied handler failed', { error })
      }
    }
    // Order is load-bearing: subscribers observe `disconnected` before the
    // reconnect loop's first `reconnecting`. `#emit` awaits subscribers, then
    // `#scheduleReconnect` runs the loop whose first action is a backoff
    // sleep, so there is no observable interleaving.
    await this.#emit({ type: 'disconnected' })
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#controller.signal.aborted) {
      return
    }
    // One open at a time. Two overlapping ones each dispose the client the other
    // just built, which aborts that client's in-flight `hub/v1/subscribe` calls —
    // and every disposed client's drain asks for another reconnect, so the overlap
    // sustains itself instead of settling. Recorded rather than dropped: the asking
    // drain may be the one belonging to the connection being built right now, and
    // dropping that leaves the adapter reporting a connection whose channel is gone.
    if (this.#reconnectGate != null || this.#opening) {
      this.#reconnectPending = true
      return
    }
    this.#receiveTask = this.#reconnectLoop().catch((error) => {
      this.#logger?.debug('hub-like reconnect task tail error', { error })
    })
  }

  /** Settle everyone waiting on the outcome of the attempt that just finished. */
  #settleAttempt(connected: boolean): void {
    const waiters = this.#attemptWaiters.splice(0)
    for (const waiter of waiters) {
      waiter(connected)
    }
  }

  async #reconnectLoop(): Promise<void> {
    let resolveGate: () => void = () => {}
    this.#reconnectGate = new Promise<void>((resolve) => {
      resolveGate = resolve
    })
    try {
      while (!this.#controller.signal.aborted && !this.#disposed) {
        const delay = computeBackoff({
          attempt: this.#reconnectAttempt++,
          base: this.#backoffBaseMs,
          max: this.#backoffMaxMs,
          jitter: this.#backoffJitter,
          getRandomValues: this.#runtime.getRandomValues,
        })
        // Raced against a wake rather than simply slept: a person who has just
        // started their hub should not wait out a backoff that has grown to
        // half a minute, and `retryNow` is how they say so.
        const wake = new Promise<void>((resolve) => {
          this.#wakeReconnect = resolve
        })
        try {
          await Promise.race([abortableSleep(delay, this.#controller.signal), wake])
        } catch {
          this.#settleAttempt(false)
          return
        } finally {
          this.#wakeReconnect = null
        }
        if (this.#disposed) {
          return
        }
        await this.#emit({ type: 'reconnecting' })
        try {
          this.#keepUnsentAcks(this.#ackBatch?.take() ?? [])
          this.#ackBatch?.dispose()
          this.#ackBatch = null
          this.#channel = null
          await this.#openInner()
          // A reconnect that follows a failed FIRST connect is the open: without
          // this the adapter still reads as never-opened, and the next
          // `#ensureOpen` would tear this live connection down to build another.
          this.#opened = true
          // Only a connection the hub answered starts the next outage's backoff
          // from scratch. An open with nothing behind it (a device holding no
          // topics yet) leaves the counter climbing, so the redials keep spacing
          // out even though each one "succeeds".
          if (this.#proven) {
            this.#reconnectAttempt = 0
          }
          // Emit before resolving the gate so awaiters observe `connected`
          // before their queued publish/subscribe resumes.
          await this.#emit({ type: 'connected' })
          return
        } catch (error) {
          this.#recoveryClient = null
          // The first failure of an outage is news; the rest are the backoff
          // working, and a hub left off overnight would otherwise fill the log
          // with the same line. Reported again the moment it reconnects.
          const context = { attempt: this.#reconnectAttempt, error }
          if (this.#reconnectAttempt === 1) {
            this.#logger?.warn('hub-like reconnect attempt failed', context)
          } else {
            this.#logger?.debug('hub-like reconnect attempt failed', context)
          }
          this.#settleAttempt(false)
        }
      }
    } finally {
      this.#recoveryClient = null
      this.#reconnectGate = null
      resolveGate()
      if (this.#opened) this.#startRemovalFlush()
      // Settled here rather than at the moment the open succeeded: a caller told
      // "connected" while the gate is still up would have its very next publish
      // refused as "a reconnect is in progress". Also catches waiters parked past
      // the end of the loop, whose promise no attempt would otherwise settle.
      this.#settleAttempt(this.#opened && this.#client != null)
      this.#replayPendingReconnect()
    }
  }

  /**
   * Answer a reconnect asked for while an open held the exclusion — typically by
   * the drain of the connection that open was building, which ended before it
   * finished. Deferred a turn rather than started here: `publish`/`subscribe` park
   * on the gate this loop just resolved, and starting the next loop synchronously
   * would take a fresh gate before any of them resumed.
   */
  #replayPendingReconnect(): void {
    if (!this.#reconnectPending || this.#disposed || this.#controller.signal.aborted) {
      return
    }
    setTimeout(() => {
      this.#scheduleReconnect()
    }, 0)
  }

  /**
   * The live client, or an error — never a connection this call opened while a
   * reconnect was already in flight.
   *
   * That loop owns the dialling and paces it on a backoff. An operation that
   * opens on its own account is paced by nothing, so a device whose hub is not
   * answering re-dials once per publish and logs each one, which is the entire
   * cost the backoff exists to bound.
   *
   * What a caller gets while the loop is running depends on whether this adapter
   * has ever been connected, and the two cases are genuinely different:
   *
   * - **Connected before.** A live setup is being repaired, so the operation
   *   WAITS. That is what makes a commit made while the hub is away park and land
   *   when it returns — the invite lane is built on it.
   * - **Never connected.** There is no setup to repair and no reason to believe
   *   the next attempt is the one that works. Waiting here hangs whoever is
   *   bringing a lane up — a device starting while its hub is off — for as long
   *   as the hub stays away, so the answer is "not now" and the loop keeps trying.
   */
  async #ready(): Promise<Client<HubProtocol>> {
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    if (this.#reconnectGate != null && !this.#opened) {
      throw new Error('hub not connected: a reconnect is in progress')
    }
    while (this.#reconnectGate != null) {
      await this.#reconnectGate
    }
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    // Only now, with nothing else retrying: this is the caller that starts the
    // first dial after a connection is lost, and the loop it schedules is what
    // paces every caller behind it.
    await this.#ensureOpen()
    // Wait out a reconnect that began while the open ran, so the operation binds
    // to the fresh client rather than to one being torn down.
    while (this.#reconnectGate != null) {
      await this.#reconnectGate
    }
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    const client = this.#client
    if (client == null) {
      throw new Error('hub-like adapter not connected')
    }
    return client
  }

  /**
   * Try the hub now instead of when the backoff says so, and answer with whether
   * that attempt connected.
   *
   * For the person who just started the hub the app has been failing to reach:
   * the backoff has grown to tens of seconds by then, and waiting it out looks
   * exactly like the app being broken. The attempt counter resets too, so a
   * manual retry that fails leaves the automatic ones starting small again
   * rather than resuming at the ceiling.
   */
  retryNow = async (): Promise<boolean> => {
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    if (this.#reconnectGate == null && this.#opened && this.#client != null) {
      return true
    }
    const attempt = new Promise<boolean>((resolve) => {
      this.#attemptWaiters.push(resolve)
    })
    this.#reconnectAttempt = 0
    if (this.#reconnectGate == null) {
      // Nothing is retrying — a first connect that failed and left no loop, or a
      // device that has never dialled. Start one; its first sleep is the base
      // delay, which the wake below cuts short.
      this.#scheduleReconnect()
    }
    this.#wakeReconnect?.()
    return await attempt
  }

  // Requests share the pacer, so the hub receives them in call order: a fetch issued after a
  // subscribe must not overtake it. Only what the hub counts against the DID costs a token.
  // A rate-limited refusal took no effect, so it is sent again once the hub's bucket has had time
  // to refill. It goes behind the requests queued meanwhile.
  async #paced<T>(request: () => Promise<T>, tokens = 1): Promise<T> {
    for (let attempt = 0; ; attempt++) {
      await this.#pacer.acquire(tokens)
      try {
        return await request()
      } catch (error) {
        if (attempt >= RATE_LIMITED_RETRIES || !(asHubError(error) instanceof RateLimitedError))
          throw error
        const waited = await abortableSleep(
          RATE_LIMITED_RETRY_MS * 2 ** attempt,
          this.#controller.signal,
        ).then(
          () => true,
          () => false,
        )
        if (!waited) throw error
      }
    }
  }

  // --- HubLike surface ---

  publish = async ({
    senderDID,
    topicID,
    payload,
    retain,
    expectedHead,
    publishID,
  }: HubPublishParams): Promise<{ sequenceID: string }> => {
    if (senderDID !== this.#localDID) {
      // The hub derives the sender from the signed `iss`; a mismatch here means
      // a caller stamped the wrong DID. The publish still uses this device's
      // identity, so surface it as a warning rather than a hard failure.
      this.#logger?.warn('hub-like publish senderDID does not match localDID', {
        senderDID,
        localDID: this.#localDID,
      })
    }
    const client = await this.#ready()
    // The log-class fields (`retain`, `expectedHead`, `publishID`) ride through to
    // the wire so a caller can drive the CAS commit lane; a mailbox publish simply
    // leaves them undefined.
    const result = await this.#paced(() =>
      client.request('hub/v1/publish', {
        param: { topicID, payload: toB64(payload), retain, expectedHead, publishID },
      }),
    ).catch(rethrowHubError)
    return { sequenceID: result.sequenceID }
  }

  fetchTopic = async ({
    topicID,
    after,
    limit,
  }: HubFetchTopicParams): Promise<HubFetchTopicResult> => {
    // The hub gates the read on subscription and derives the caller from the
    // signed `iss`, so `subscriberDID` is never a wire field.
    const client = await this.#ready()
    const result = await this.#paced(
      () => client.request('hub/v1/topic/fetch', { param: { topicID, after, limit } }),
      0,
    ).catch(rethrowHubError)
    return {
      messages: result.messages.map((message) => ({
        sequenceID: message.sequenceID,
        senderDID: message.senderDID,
        topicID: message.topicID,
        payload: fromB64(message.payload),
        // Derived, not carried: the fetch reply has no such field and needs none. A
        // topic's log holds log-class frames and nothing else, and the position this
        // reply serves a frame at IS the sequenceID it serves it under — the value
        // `after`, `head` and `oldest` are compared against.
        logPosition: message.sequenceID,
      })),
      head: result.head,
      oldest: result.oldest,
      gap: result.gap,
    }
  }

  subscribe = async ({
    subscriberDID: _subscriberDID,
    topicID,
    ...options
  }: HubBaseSubscribeParams): Promise<void> => {
    // A subscription is a DECLARATION, not an operation: the adapter re-issues
    // every registered topic on the next connection, so registering it is the
    // whole of what a caller needs. Parking here instead — as a publish does,
    // because a publish has to actually reach the hub — would hang the caller
    // standing a group's lane up for as long as the hub stays away, and that
    // caller is usually a device starting while its hub is off.
    if (this.#reconnectGate != null && this.#recoveryClient == null) {
      this.#retainTopic(topicID)
      return
    }
    if (this.#recoveryClient == null) await this.#ready()
    for (;;) {
      const connectionEnded = this.#receiveTask
      const pending = this.#issueSubscribe(topicID, options)
      const settled = pending.then(
        () => {},
        () => {},
      )
      this.#pendingSubscribes.add(settled)
      let accepted: boolean
      try {
        accepted = await pending
      } finally {
        this.#pendingSubscribes.delete(settled)
      }
      if (accepted) return
      // A transport failure cannot count as acceptance. Wait for its recovery.
      await connectionEnded
      await this.#ready()
    }
  }

  async #issueSubscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      // In-flight acquiring holders count here even before acceptance. A later
      // release cannot erase one, and a queued removal sees the newer subscribe.
      this.#pendingRemovals.delete(topicID)
      await this.#queueTopic(topicID, () =>
        this.#paced(async () => {
          if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) {
            await this.#subscribeTopic(topicID, options)
          }
        }),
      )
    } catch (error) {
      // Registration follows ACCEPTANCE, with one exception. The reconnect path
      // re-issues every registered topic, so a transient failure has to stay
      // registered or the reconnect that would heal it never asks again. A permanent
      // refusal must not: it would be re-issued on every reconnect for the peer's
      // whole life, each time answered the same way and logged as a warning nobody
      // reads. Classified on the REBUILT error, since the refusal crosses the wire as
      // a code and the classifier matches the class.
      const hubError = asHubError(error)
      if (!(error instanceof RequestError)) {
        this.#armTopic(topicID)
        this.#logger?.debug('hub-like subscribe deferred to the next connection', {
          topicID,
          error,
        })
        return false
      }
      if (!isPermanentSubscribeFailure(hubError)) {
        // Registered at zero holders, NOT retained: this caller is being told the
        // subscribe failed, so it holds nothing and will not unsubscribe. Counting
        // it as a holder here and again when it retries leaves a count no
        // unsubscribe can drain, and "only the last holder tells the hub" then
        // means the hub is never told at all.
        this.#armTopic(topicID)
      }
      throw hubError
    } finally {
      const subscribing = (this.#subscribingTopics.get(topicID) ?? 0) - 1
      if (subscribing > 0) {
        this.#subscribingTopics.set(topicID, subscribing)
      } else {
        this.#subscribingTopics.delete(topicID)
      }
    }
    this.#retainTopic(topicID)
    return true
  }

  unsubscribe = async ({
    subscriberDID: _subscriberDID,
    topicID,
  }: HubBaseUnsubscribeParams): Promise<void> => {
    if (this.#disposed) throw new Error('hub-like adapter disposed')
    // Only the last holder tells the hub.
    const remaining = (this.#activeTopics.get(topicID) ?? 0) - 1
    if (remaining > 0) {
      this.#activeTopics.set(topicID, remaining)
      return
    }
    this.#activeTopics.delete(topicID)
    // A subscribe still unanswered is a holder the count does not show yet. The hub applies
    // requests in order, so an unsubscribe sent now lands after it and deafens that holder.
    if (this.#subscribingTopics.has(topicID)) return
    this.#pendingRemovals.set(topicID, { generation: this.#topicGenerations.get(topicID) })
    // Release synchronously, before readiness can park behind a new reconnect.
    if (this.#reconnectGate != null) return
    await this.#ready()
    await this.#removeTopic(topicID).catch(rethrowHubError)
  }

  #queueTopic(topicID: string, operation: () => Promise<void>): Promise<void> {
    const previous = this.#topicOperations.get(topicID) ?? Promise.resolve()
    const task = previous.then(operation)
    // A failed operation must not poison later operations on this topic.
    const tail = task.catch(() => {})
    this.#topicOperations.set(topicID, tail)
    void tail.then(() => {
      if (this.#topicOperations.get(topicID) === tail) this.#topicOperations.delete(topicID)
    })
    return task
  }

  #topicClient(): Client<HubProtocol> {
    if (this.#disposed) throw new Error('hub-like adapter disposed')
    const client = this.#client
    if (client == null) throw new Error('hub-like adapter not connected')
    return client
  }

  async #subscribeTopic(topicID: string, options?: HubSubscribeOptions): Promise<void> {
    const client = this.#topicClient()
    const before = this.#pendingRemovals.get(topicID)
    const { generation } = await client.request('hub/v1/subscribe', {
      param: { topicID, retention: options?.retention },
    })
    this.#topicGenerations.set(topicID, generation)
    const removal = this.#pendingRemovals.get(topicID)
    // A release DURING this request owns its result. A release before it keeps its old fence.
    if (removal != null && removal !== before) removal.generation = generation
    if (this.#client !== client) throw new Error('hub-like connection replaced during subscribe')
  }

  #removeTopic(topicID: string): Promise<void> {
    return this.#queueTopic(topicID, async () => {
      await this.#pacer.acquire(1)
      if (this.#disposed) return
      if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) return
      const removal = this.#pendingRemovals.get(topicID)
      if (removal == null) return
      let client = this.#topicClient()
      // Foreground and recovery cleanup may both have queued this release.
      if (removal.failedClient === client) throw removal.error
      this.#pendingRemovals.delete(topicID)
      try {
        if (removal.generation == null) {
          // Claim inherited membership on this connection before removing it with a fence.
          const { generation } = await client.request('hub/v1/subscribe', { param: { topicID } })
          removal.generation = generation
          this.#topicGenerations.set(topicID, generation)
          await this.#pacer.acquire(1)
          // The refresh fence remains valid even if pacing spans a connection change.
          client = this.#topicClient()
        }
        await client.request('hub/v1/unsubscribe', {
          param: { topicID, expectedGeneration: removal.generation },
        })
        if (
          !this.#pendingRemovals.has(topicID) &&
          this.#topicGenerations.get(topicID) === removal.generation
        ) {
          this.#topicGenerations.delete(topicID)
        }
      } catch (error) {
        removal.failedClient = client
        removal.error = error
        if (
          !this.#activeTopics.has(topicID) &&
          !this.#subscribingTopics.has(topicID) &&
          !this.#pendingRemovals.has(topicID)
        ) {
          this.#pendingRemovals.set(topicID, removal)
        }
        throw error
      }
    })
  }

  #startRemovalFlush(): void {
    if (this.#client == null || this.#disposed) return
    // Fixed snapshot outside readiness. Failures surface here and retry at the
    // next recovery without holding unrelated topics or the reconnect gate.
    for (const topicID of [...this.#pendingRemovals.keys()]) {
      void this.#removeTopic(topicID).catch((reason) => {
        this.#logger?.warn('hub-like deferred unsubscribe failed', {
          topicID,
          error: asHubError(reason),
        })
      })
    }
  }

  #retainTopic(topicID: string): void {
    this.#pendingRemovals.delete(topicID)
    this.#activeTopics.set(topicID, (this.#activeTopics.get(topicID) ?? 0) + 1)
  }

  /**
   * Register a topic for re-issue on the next connection without counting a
   * holder for it. A zero-count entry is re-subscribed like any other — the
   * reconnect reads the keys — and is released by the first `unsubscribe`.
   */
  #armTopic(topicID: string): void {
    this.#pendingRemovals.delete(topicID)
    if (!this.#activeTopics.has(topicID)) {
      this.#activeTopics.set(topicID, 0)
    }
  }

  receive = ({
    subscriberDID: _subscriberDID,
    ...options
  }: DeviceHubReceiveParams): HubReceiveSubscription => {
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    const sink = new ReceiveSink(options)
    this.#sinks.add(sink)
    // The first receive() brings the connection up so the drain has a channel to
    // read from; later calls are idempotent. A late subscriber registers its
    // sink before this resolves, so no in-flight message is lost to it. Failures
    // surface through lifecycle events + retry.
    void this.#ensureOpen().catch((error) => {
      this.#logger?.warn('hub-like open on receive failed', { error })
    })

    // Removing one sink ends only that subscription; the shared drain,
    // connection and AckBatch persist while any other sink remains. Full
    // teardown happens only via the adapter's dispose().
    const removeSink = (): void => {
      if (this.#sinks.delete(sink)) {
        sink.stop()
      }
    }

    const iterator: AsyncIterator<StoredMessage> = {
      next: (): Promise<DoneResult> => sink.next(),
      return: (): Promise<DoneResult> => {
        removeSink()
        return Promise.resolve({ value: undefined, done: true })
      },
    }

    return {
      [Symbol.asyncIterator]: () => iterator,
      return: () => {
        removeSink()
      },
      ack: (sequenceID: string): void => {
        // Dedupe across all sinks: the first ack for a sequenceID feeds the
        // shared AckBatch; repeats (same or another sink) are no-ops until the
        // batch flushes and prunes it. If no batch is live (mid-reconnect), skip
        // recording so a post-reconnect re-ack still reaches the hub.
        if (this.#ackedPending.has(sequenceID)) {
          return
        }
        const ackBatch = this.#ackBatch
        if (ackBatch == null) {
          this.#keepUnsentAcks([sequenceID])
          return
        }
        this.#ackedPending.add(sequenceID)
        ackBatch.add(sequenceID)
      },
    }
  }

  #keepUnsentAcks(ids: Array<string>): void {
    for (const id of ids) {
      this.#unsentAcks.add(id)
      if (this.#unsentAcks.size > MAX_UNSENT_ACKS) {
        this.#unsentAcks.delete(this.#unsentAcks.values().next().value as string)
      }
    }
  }

  // Fan the decoded message out to every active sink. Sinks whose mux has no
  // listener for the topic simply never pull/ack it; that is expected and the
  // hub redelivers such messages on reconnect.
  #pushMessage(message: StoredMessage): void {
    if (this.#disposed) {
      return
    }
    for (const sink of this.#sinks) {
      sink.push(message)
    }
  }

  // --- disposal ---

  dispose = async (): Promise<void> => {
    if (this.#disposed) {
      return
    }
    this.#disposed = true
    this.#recoveryClient = null

    // Send the pending acks BEFORE the abort: the channel belongs to a client
    // created with this controller's signal, so after `abort()` every send fails.
    // An ack that never reaches the hub is redelivered to the next engine, which
    // cannot open it again: MLS spent the frame's generation on the first open.
    // Bounded, so a connection that is already dead cannot hold the dispose.
    const ackBatch = this.#ackBatch
    this.#ackBatch = null
    if (ackBatch != null) {
      const flushAcks = async (): Promise<void> => {
        const queueUnsent = (): void => {
          const carried = [...this.#unsentAcks]
          this.#unsentAcks.clear()
          for (const id of carried) {
            this.#ackedPending.add(id)
            ackBatch.add(id)
          }
        }
        queueUnsent()
        await ackBatch.flush()
        // A send already in flight may have failed during the drain. Retry it
        // once without spinning on a dead connection or extending the timeout.
        if (!this.#controller.signal.aborted && this.#unsentAcks.size > 0) {
          queueUnsent()
          await ackBatch.flush()
        }
      }
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        await Promise.race([
          flushAcks(),
          new Promise<void>((resolve) => {
            timer = setTimeout(resolve, DISPOSE_ACK_FLUSH_TIMEOUT_MS)
          }),
        ])
      } catch (error) {
        this.#logger?.debug('hub-like ack flush during dispose failed', { error })
      } finally {
        clearTimeout(timer)
      }
      ackBatch.dispose()
    }

    const unacknowledged = new Set([...this.#ackedPending, ...this.#unsentAcks])
    if (unacknowledged.size > 0) {
      this.#logger?.warn('hub-like disposed with unacknowledged frames', {
        count: unacknowledged.size,
      })
    }

    this.#controller.abort()

    // End every subscription: stop each sink (resolving parked waiters as done)
    // and drop them. New receive() calls are rejected once disposed.
    for (const sink of this.#sinks) {
      sink.stop()
    }
    this.#sinks.clear()

    // Close the channel before awaiting the receive task so the reader unblocks.
    try {
      this.#channel?.close()
    } catch {
      // ignore
    }

    // And drop the client BEFORE that await, not after. The task may be the
    // reconnect loop rather than a drain, and a loop parked inside an open is
    // waiting on requests that settle only when their client is disposed — so
    // awaiting the task first is a dispose that waits on itself.
    const client = this.#client
    this.#client = null
    if (client != null) {
      try {
        await client.dispose()
      } catch (error) {
        this.#logger?.debug('hub-like client dispose failed', { error })
      }
    }

    try {
      await this.#receiveTask
    } catch {
      // ignore
    }

    this.#channel = null
    this.#receiveTask = null
    this.#activeTopics.clear()
    this.#pendingRemovals.clear()
    this.#topicGenerations.clear()
    this.#ackedPending.clear()
  }
}

export function createHubLike(params: CreateHubLikeParams): ReconnectingDeviceHub {
  return new HubLikeAdapter(params)
}
