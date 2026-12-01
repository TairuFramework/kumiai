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
import { assertRetryBackoff, defer, sleep } from '@sozai/async'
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
// The longest a device idles after its hub returns, often with someone watching: keep it short.
const DEFAULT_BACKOFF_MAX_MS = 30000
const DEFAULT_BACKOFF_JITTER = 0.25
// How long an open waits for subscribes the previous client's dispose should abort. A client that
// has not aborted them within one base delay never will.
const INTERRUPTED_SUBSCRIBE_WAIT_MS = DEFAULT_BACKOFF_BASE_MS

const DISPOSED_SENTINEL = Symbol('disposed')

/**
 * One reconnecting hub per (device DID, hub URL), connecting lazily on first use. The hub delivers
 * each frame to a DID once, so a single `hub/receive` drain feeds every `receive()` sink; sinks
 * outlive reconnects and acks are deduped across them. Topic demux is the caller's.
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
  // Unanswered subscribes. A dispose interrupts them; an open waits for that before reading topics.
  #pendingSubscribes = new Set<Promise<void>>()
  #reconnectAttempt = 0
  // Up while a reconnect runs; operations wait on it.
  #reconnectGate: Promise<void> | null = null
  #recoveryClient: Client<HubProtocol> | null = null
  // The exclusion #scheduleReconnect enforces: one #openInner at a time, on either path.
  #opening = false
  // A reconnect asked for while one was already in flight, replayed once it ends.
  #reconnectPending = false
  // Cuts the backoff sleep short; set only while the loop sleeps.
  #wakeReconnect: (() => void) | null = null
  #attemptWaiters: Array<(connected: boolean) => void> = []
  #opened = false
  // The hub answered or delivered on this connection. An HTTP client does no I/O until it writes,
  // so an open without proof must not reset the backoff, or a dead hub is redialled at base delay.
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
    // Here, not first inside the reconnect loop.
    assertRetryBackoff({
      initialMs: this.#backoffBaseMs,
      maxMs: this.#backoffMaxMs,
      jitter: { ratio: this.#backoffJitter },
    })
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

  #events = new EventEmitter<{ status: MailboxHubEvent }>()

  get events(): MailboxHubEvents {
    return this.#events
  }

  // A throwing listener must never break the state machine.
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
        // This open's channel may have ended mid-open, asking while the exclusion held.
        this.#replayPendingReconnect()
      })
      .catch((error) => {
        this.#openPromise = null
        // Without a drain nothing else retries a failed FIRST connect, and a device that never
        // publishes would stay offline.
        this.#scheduleReconnect()
        throw error
      })
    this.#openPromise = promise
    return promise
  }

  async #openInner(): Promise<void> {
    this.#opening = true
    // Earlier reconnect requests are answered by this attempt.
    this.#reconnectPending = false
    try {
      await this.#openConnection()
    } finally {
      this.#opening = false
    }
  }

  async #openConnection(): Promise<void> {
    const previous = this.#client
    this.#client = null
    this.#recoveryClient = null
    this.#proven = false
    // Detach BEFORE the dispose, or the ending drain reads as current and schedules a reconnect.
    this.#channel = null
    if (previous != null) {
      try {
        await previous.dispose()
      } catch (error) {
        this.#logger?.debug('hub-like previous client dispose failed', { error })
      }
    }

    // An interrupted subscribe records its topic, read below, possibly turns after the dispose.
    // Bounded, so a client that never aborts cannot hold the reconnect back.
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
      // Disposed while the factory ran: nothing would ever close this client.
      await client.dispose().catch(() => {})
      throw new Error('hub-like adapter disposed')
    }
    this.#client = client
    const channel = client.createChannel('hub/v1/receive', {
      param: {},
      signal: this.#controller.signal,
    }) as ReceiveChannel
    this.#channel = channel
    // Keep the rejection: a refusal is visible ONLY here, the drain sees a clean end. It races the
    // close, so `#handleChannelEnd` re-awaits the call.
    this.#channelFailure = null
    void channel.catch((error) => {
      this.#channelFailure = error
    })
    this.#acks.connect((ids) => channel.send({ ack: ids }))
    this.#receiveTask = this.#runReceiveLoop(client, channel).catch((error) => {
      this.#logger?.debug('hub-like receive task tail error', { error })
    })

    // A fixed snapshot, then the declarations made during its await.
    const topics = this.#topics.topics()
    const attempted = new Set<string>()
    const results = await Promise.allSettled(
      topics.map((topicID) =>
        this.#topics.resubscribe(topicID, (attemptedID) => {
          attempted.add(attemptedID)
        }),
      ),
    )
    // Cutover and the `declared` read must stay in one synchronous turn: later subscribes await
    // their own acceptance on the fresh client and must not extend recovery's second snapshot.
    this.#recoveryClient =
      this.#reconnectGate != null && this.#channel === channel && !this.#disposed ? client : null
    const declared = this.#topics.topics().filter((topicID) => !attempted.has(topicID))
    topics.push(...declared)
    results.push(
      ...(await Promise.allSettled(declared.map((topicID) => this.#topics.resubscribe(topicID)))),
    )
    if (topics.length === 0) return
    // None reached the hub: reporting this open would cost a full connect cycle per base delay.
    // A refusal is an answer: it counts as reaching the hub.
    if (!results.some(hubAnswered)) {
      const [first] = results as Array<PromiseRejectedResult>
      // Debug, once: the reconnect reports the outage.
      this.#logger?.debug('hub-like open reached no hub', { topics: topics.length })
      throw first?.reason ?? new Error('hub did not answer any subscribe')
    }
    // Only an accepted subscribe proves the device is back; refusals must not reset the backoff.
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
        // React Native's AbortController has no `reason`: a torn-down client rejects `undefined`.
        error: error ?? 'aborted (no reason)',
      })
      if (isPermanentSubscribeFailure(error)) {
        this.#topics.forget(topicID)
      } else {
        failed.push(topicID)
      }
    }
    if (failed.length > 0) {
      // Otherwise deaf on these topics until the next drop. Retried on this connection, not by
      // cycling it: operations wait on the reconnect gate, so cycling would wedge the device.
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

  /** Re-issue failed subscribes until they land or `client` is gone; a reconnect takes over then. */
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
        // Unsubscribed meanwhile: dropped.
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
          // Spread, never assigned: a present `undefined` key would move a consumer's durable
          // cursor past every log frame.
          ...(value.logPosition != null ? { logPosition: value.logPosition } : {}),
        })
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
    // A superseded drain is not a disconnect; reporting it would loop reconnects forever.
    // Unreachable under `#scheduleReconnect`'s exclusion, kept as the guard against that loop.
    const superseded = this.#channel !== channel
    if (!this.#controller.signal.aborted && !this.#disposed && !superseded) {
      this.#recoveryClient = null
      // Gate before the first await: after a refusal, a publish would sign the refused audience.
      // A gate already up belongs to an open in flight.
      const hold = this.#reconnectGate == null ? defer<void>() : null
      if (hold != null) this.#reconnectGate = hold.promise
      try {
        await this.#handleChannelEnd(channel, caughtError)
      } finally {
        // Released and replaced in one turn, so a waiter resuming finds the loop's gate.
        if (hold != null && this.#reconnectGate === hold.promise) this.#reconnectGate = null
        hold?.resolve()
        this.#scheduleReconnect()
      }
    }
  }

  async #handleChannelEnd(channel: ReceiveChannel, caughtError: unknown): Promise<void> {
    // The close can beat the rejection: await the call, or a refusal reads as a plain disconnect
    // and `onAccessDenied` never fires.
    if (caughtError == null && this.#channelFailure == null) {
      await channel.catch(() => {})
    }
    const refusal = caughtError ?? this.#channelFailure
    const reason =
      refusal instanceof Error && refusal.message ? refusal.message : 'receive loop ended'
    this.#logger?.debug('hub-like receive loop ended, scheduling reconnect', { reason })
    // Awaited before the reconnect: the handler may correct the next dial's audience.
    if (this.#onAccessDenied != null && isAccessDenied(refusal)) {
      try {
        await this.#onAccessDenied()
      } catch (error) {
        this.#logger?.warn('hub-like access-denied handler failed', { error })
      }
    }
    // Load-bearing: `disconnected` reaches subscribers before the loop's first `reconnecting`.
    await this.#emit({ type: 'disconnected' })
  }

  #scheduleReconnect(): void {
    if (this.#disposed || this.#controller.signal.aborted) {
      return
    }
    // One open at a time: overlapping opens dispose each other's clients, and the overlap sustains
    // itself. Recorded, not dropped: the asker may be the drain of the connection being built.
    if (this.#reconnectGate != null || this.#opening) {
      this.#reconnectPending = true
      return
    }
    this.#receiveTask = this.#reconnectLoop().catch((error) => {
      this.#logger?.debug('hub-like reconnect task tail error', { error })
    })
  }

  #settleAttempt(connected: boolean): void {
    const waiters = this.#attemptWaiters.splice(0)
    for (const waiter of waiters) {
      waiter(connected)
    }
  }

  async #reconnectLoop(): Promise<void> {
    const gate = defer<void>()
    this.#reconnectGate = gate.promise
    try {
      while (!this.#controller.signal.aborted && !this.#disposed) {
        const delay = this.#backoff(this.#reconnectAttempt++)
        // `retryNow` wakes it.
        const wake = defer<void>()
        this.#wakeReconnect = wake.resolve
        try {
          await Promise.race([sleep(delay, this.#controller.signal), wake.promise])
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
          // After a failed FIRST connect, or `#ensureOpen` would tear this connection down.
          this.#opened = true
          // Unproven opens (no topics yet) leave the backoff climbing.
          if (this.#proven) {
            this.#reconnectAttempt = 0
          }
          // Before the gate resolves, so `connected` precedes queued operations.
          await this.#emit({ type: 'connected' })
          return
        } catch (error) {
          this.#recoveryClient = null
          // Warn once per outage; the rest is the backoff working.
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
      gate.resolve()
      if (this.#opened) this.#topics.flushRemovals()
      // Settled after the gate drops, or a caller told "connected" would be refused next publish.
      // Also settles waiters parked past the loop's end.
      this.#settleAttempt(this.#opened && this.#client != null)
      this.#replayPendingReconnect()
    }
  }

  /**
   * Answer a reconnect asked for while an open held the exclusion. Deferred a turn: callers parked
   * on the resolved gate must resume before the next loop takes a fresh one.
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
   * The live client, never one opened alongside a running reconnect: that loop owns the paced
   * dialling. While it runs, a previously connected adapter WAITS (a commit made offline lands on
   * return; the invite lane relies on it), and a never-connected one fails fast rather than hang
   * whoever is bringing a lane up.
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
    // Nothing else is retrying: this starts the first dial, and its loop paces later callers.
    await this.#ensureOpen()
    // Bind to the fresh client, not one a reconnect started meanwhile is tearing down.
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
   * Try the hub now and answer whether it connected. Resets the backoff, so a failed manual retry
   * leaves the automatic ones starting small.
   */
  retryNow = async (): Promise<boolean> => {
    if (this.#disposed) {
      throw new Error('hub-like adapter disposed')
    }
    if (this.#reconnectGate == null && this.#opened && this.#client != null) {
      return true
    }
    const attempt = defer<boolean>()
    this.#attemptWaiters.push(attempt.resolve)
    this.#reconnectAttempt = 0
    if (this.#reconnectGate == null) {
      // Nothing is retrying: start a loop, whose first sleep the wake below cuts short.
      this.#scheduleReconnect()
    }
    this.#wakeReconnect?.()
    return await attempt.promise
  }

  publish = async ({
    senderDID,
    topicID,
    payload,
    retain,
    expectedHead,
    publishID,
  }: HubPublishParams): Promise<{ sequenceID: string }> => {
    if (senderDID !== this.#localDID) {
      // The hub takes the sender from the signed `iss`, so this is only a caller bug to surface.
      this.#logger?.warn('hub-like publish senderDID does not match localDID', {
        senderDID,
        localDID: this.#localDID,
      })
    }
    const client = await this.#ready()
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
    // The hub takes the caller from the signed `iss`: `subscriberDID` is never on the wire.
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
        // A topic log's sequenceID IS the log position.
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
    // A DECLARATION: every registered topic is re-issued on the next connection. Parking like a
    // publish would hang a lane being set up for as long as the hub stays away.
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
      // A transport failure is not acceptance: wait for recovery.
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
    // Released synchronously, before readiness can park behind a reconnect.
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
    // The sink is registered first, so a late subscriber misses no in-flight frame.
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

  dispose = async (): Promise<void> => {
    if (this.#disposed) {
      return
    }
    this.#disposed = true
    this.#recoveryClient = null

    // Acks go BEFORE the abort, which fails every send. An unacked frame is redelivered and MLS
    // cannot open it twice. Bounded, so a dead connection cannot hold the dispose.
    const draining = this.#acks.drainForDispose()
    if (draining != null) await draining

    const unacknowledged = this.#acks.unacknowledgedCount()
    if (unacknowledged > 0) {
      this.#logger?.warn('hub-like disposed with unacknowledged frames', {
        count: unacknowledged,
      })
    }

    this.#controller.abort()

    this.#fanout.close()

    // Before awaiting the receive task, so the reader unblocks.
    try {
      this.#channel?.close()
    } catch {
      // ignore
    }

    // Also before that await: a reconnect loop parked in an open waits on requests that settle
    // only when this client is disposed.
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
