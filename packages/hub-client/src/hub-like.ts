import type { Client } from '@enkaku/client'
import type { HubProtocol, StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubBaseSubscribeParams,
  HubBaseUnsubscribeParams,
  HubFetchTopicParams,
  HubFetchTopicResult,
  HubPublishParams,
  HubReceiveSubscription,
  MailboxHubEvent,
  MailboxHubEvents,
} from '@kumiai/hub-tunnel'
import { sleep } from '@sozai/async'
import { fromB64, toB64 } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import { computeBackoff } from './ack-backoff.js'
import { AckLedger } from './ack-ledger.js'
import {
  asHubError,
  hubAnswered,
  isAccessDenied,
  isPermanentSubscribeFailure,
  rethrowHubError,
} from './hub-errors.js'
import type {
  CreateHubLikeParams,
  DeviceHubReceiveParams,
  ReceiveChannel,
  ReconnectingDeviceHub,
} from './hub-like-types.js'
import { pacedRequest } from './paced-request.js'
import { ReceiveFanout } from './receive-fanout.js'
import { createRequestPacer, HUB_REQUEST_PACE, type RequestPacer } from './request-pacer.js'
import { TopicSubscriptions } from './topic-subscriptions.js'

export type {
  CreateHubLikeParams,
  DeviceHub,
  DeviceHubReceiveOptions,
  DeviceHubReceiveParams,
  ReconnectingDeviceHub,
} from './hub-like-types.js'

const DEFAULT_ACK_FLUSH_MS = 500
const DEFAULT_ACK_FLUSH_MAX = 10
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
  #backoffBaseMs: number
  #backoffMaxMs: number
  #backoffJitter: number

  #client: Client<HubProtocol> | null = null
  #channel: ReceiveChannel | null = null
  // Why the current `hub/receive` call ended, when it ended by being refused.
  #channelFailure: unknown = null
  #receiveTask: Promise<void> | null = null
  #controller = new AbortController()
  #topics: TopicSubscriptions
  // Subscribes still waiting on a reply, each settling only after it has updated
  // `#activeTopics`. A dispose interrupts them, and an open waits for that before
  // reading the topics it re-issues.
  #pendingSubscribes = new Set<Promise<void>>()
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

  #fanout = new ReceiveFanout()
  #acks: AckLedger
  #pacer: RequestPacer

  #runtime: Runtime

  constructor(params: CreateHubLikeParams) {
    this.#runtime = params.runtime
    this.#createClient = params.createClient
    this.#localDID = params.localDID
    this.#onAccessDenied = params.onAccessDenied
    this.#logger = params.logger
    this.#backoffBaseMs = params.backoffBaseMs ?? DEFAULT_BACKOFF_BASE_MS
    this.#backoffMaxMs = params.backoffMaxMs ?? DEFAULT_BACKOFF_MAX_MS
    this.#backoffJitter = params.backoffJitter ?? DEFAULT_BACKOFF_JITTER
    this.#pacer =
      params.pacer ??
      createRequestPacer({ ...HUB_REQUEST_PACE, monotonicNow: params.runtime.monotonicNow })
    this.#acks = new AckLedger({
      flushMs: params.ackFlushMs ?? DEFAULT_ACK_FLUSH_MS,
      flushMax: params.ackFlushMax ?? DEFAULT_ACK_FLUSH_MAX,
      signal: this.#controller.signal,
      logger: params.logger,
    })
    this.#topics = new TopicSubscriptions({
      pacer: this.#pacer,
      signal: this.#controller.signal,
      getClient: () => this.#client,
      isDisposed: () => this.#disposed,
      logger: params.logger,
    })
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
        this.#topics.flushRemovals()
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
    this.#acks.connect((ids) => channel.send({ ack: ids }))
    this.#receiveTask = this.#runReceiveLoop(client, channel).catch((error) => {
      this.#logger?.debug('hub-like receive task tail error', { error })
    })

    // Recover a fixed snapshot, then capture declarations made during its await.
    const topics = this.#topics.topics()
    const attempted = new Set<string>()
    const results = await Promise.allSettled(
      topics.map((topicID) =>
        this.#topics.resubscribe(topicID, (attemptedID) => {
          attempted.add(attemptedID)
        }),
      ),
    )
    // From this synchronous cutover, new subscribes await their own acceptance
    // on the fresh client. They cannot extend recovery's fixed second snapshot.
    this.#recoveryClient =
      this.#reconnectGate != null && this.#channel === channel && !this.#disposed ? client : null
    const declared = this.#topics.topics().filter((topicID) => !attempted.has(topicID))
    topics.push(...declared)
    results.push(
      ...(await Promise.allSettled(declared.map((topicID) => this.#topics.resubscribe(topicID)))),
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
        this.#topics.forget(topicID)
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

  #backoff(attempt: number): number {
    return computeBackoff({
      attempt,
      base: this.#backoffBaseMs,
      max: this.#backoffMaxMs,
      jitter: this.#backoffJitter,
      getRandomValues: this.#runtime.getRandomValues,
    })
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
        await sleep(this.#backoff(attempt++), this.#controller.signal)
      } catch {
        return
      }
      if (this.#client !== client || this.#disposed) {
        return
      }
      const results = await Promise.allSettled(
        pending.map((topicID) => this.#topics.resubscribe(topicID)),
      )
      const stillFailing: Array<string> = []
      for (const [i, result] of results.entries()) {
        const topicID = pending[i]
        if (topicID == null || result.status !== 'rejected') {
          continue
        }
        if (isPermanentSubscribeFailure(asHubError(result.reason))) {
          this.#topics.forget(topicID)
        } else if (this.#topics.has(topicID)) {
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
        const delay = this.#backoff(this.#reconnectAttempt++)
        // Raced against a wake rather than simply slept: a person who has just
        // started their hub should not wait out a backoff that has grown to
        // half a minute, and `retryNow` is how they say so.
        const wake = new Promise<void>((resolve) => {
          this.#wakeReconnect = resolve
        })
        try {
          await Promise.race([sleep(delay, this.#controller.signal), wake])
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
          this.#acks.detach()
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
      if (this.#opened) this.#topics.flushRemovals()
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
    const result = await pacedRequest(this.#pacer, this.#controller.signal, () =>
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
    const result = await pacedRequest(
      this.#pacer,
      this.#controller.signal,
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
      this.#topics.retain(topicID)
      return
    }
    if (this.#recoveryClient == null) await this.#ready()
    for (;;) {
      const connectionEnded = this.#receiveTask
      const pending = this.#topics.subscribe(topicID, options)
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

  unsubscribe = async ({
    subscriberDID: _subscriberDID,
    topicID,
  }: HubBaseUnsubscribeParams): Promise<void> => {
    if (this.#disposed) throw new Error('hub-like adapter disposed')
    if (!this.#topics.release(topicID)) return
    // Release synchronously, before readiness can park behind a new reconnect.
    if (this.#reconnectGate != null) return
    await this.#ready()
    await this.#topics.remove(topicID).catch(rethrowHubError)
  }

  receive = ({
    subscriberDID: _subscriberDID,
    ...options
  }: DeviceHubReceiveParams): HubReceiveSubscription => {
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    const subscription = this.#fanout.open(options, (sequenceID) => {
      this.#acks.ack(sequenceID)
    })
    // The first receive() brings the connection up so the drain has a channel to
    // read from; later calls are idempotent. A late subscriber registers its
    // sink before this resolves, so no in-flight message is lost to it. Failures
    // surface through lifecycle events + retry.
    void this.#ensureOpen().catch((error) => {
      this.#logger?.warn('hub-like open on receive failed', { error })
    })
    return subscription
  }

  #pushMessage(message: StoredMessage): void {
    if (this.#disposed) {
      return
    }
    this.#fanout.push(message)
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
    const draining = this.#acks.drainForDispose()
    if (draining != null) await draining

    const unacknowledged = this.#acks.unacknowledgedCount()
    if (unacknowledged > 0) {
      this.#logger?.warn('hub-like disposed with unacknowledged frames', {
        count: unacknowledged,
      })
    }

    this.#controller.abort()

    // End every subscription: stop each sink (resolving parked waiters as done)
    // and drop them. New receive() calls are rejected once disposed.
    this.#fanout.close()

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
    this.#topics.clear()
    this.#acks.clear()
  }
}

export function createHubLike(params: CreateHubLikeParams): ReconnectingDeviceHub {
  return new HubLikeAdapter(params)
}
