import { type Client, RequestError } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubSubscribeOptions } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'

import { asHubError, isPermanentSubscribeFailure } from './hub-errors.js'
import { pacedRequest } from './paced-request.js'
import type { RequestPacer } from './request-pacer.js'

export type TopicSubscriptionsParams = {
  pacer: RequestPacer
  /** The adapter's signal, cutting rate-limit retries short on dispose. */
  signal: AbortSignal
  /** The adapter's current client, or null between connections. */
  getClient: () => Client<HubProtocol> | null
  isDisposed: () => boolean
  logger?: Logger
}

/**
 * The topics this device holds on the hub: holder counts, in-flight subscribes,
 * generation fences and deferred releases, with every wire operation on a topic
 * run through that topic's chain.
 */
export class TopicSubscriptions {
  #pacer: RequestPacer
  #signal: AbortSignal
  #getClient: () => Client<HubProtocol> | null
  #isDisposed: () => boolean
  #logger?: Logger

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
  // Holders whose subscribe is on the wire, unanswered: `#activeTopics` counts a holder only once
  // the hub accepts it. A release must not tell the hub to forget a topic one of them is taking.
  #subscribingTopics = new Map<string, number>()

  constructor(params: TopicSubscriptionsParams) {
    this.#pacer = params.pacer
    this.#signal = params.signal
    this.#getClient = params.getClient
    this.#isDisposed = params.isDisposed
    this.#logger = params.logger
  }

  /** Every registered topic, held or armed. */
  topics(): Array<string> {
    return [...this.#activeTopics.keys()]
  }

  has(topicID: string): boolean {
    return this.#activeTopics.has(topicID)
  }

  /** Stop re-issuing a topic the hub refused for good. */
  forget(topicID: string): void {
    this.#activeTopics.delete(topicID)
  }

  /**
   * Re-issue a registered topic on the current client. `onAttempt` runs only if
   * the topic is still registered when its turn comes.
   */
  resubscribe(topicID: string, onAttempt?: (topicID: string) => void): Promise<void> {
    return this.#queueTopic(topicID, () =>
      pacedRequest(this.#pacer, this.#signal, async () => {
        if (this.#activeTopics.has(topicID)) {
          onAttempt?.(topicID)
          await this.#subscribeTopic(topicID)
        }
      }),
    )
  }

  /**
   * Subscribe one holder on the current client. Resolves true once the hub
   * accepted it, false on a transport failure (the topic stays armed for the
   * next connection); a hub refusal rejects with the rebuilt hub error.
   */
  async subscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      // In-flight acquiring holders count here even before acceptance. A later
      // release cannot erase one, and a queued removal sees the newer subscribe.
      this.#pendingRemovals.delete(topicID)
      await this.#queueTopic(topicID, () =>
        pacedRequest(this.#pacer, this.#signal, async () => {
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
    this.retain(topicID)
    return true
  }

  /**
   * Drop one holder. True when it was the last one and the hub has to be told,
   * in which case the release is already recorded for `remove`.
   */
  release(topicID: string): boolean {
    // Only the last holder tells the hub.
    const remaining = (this.#activeTopics.get(topicID) ?? 0) - 1
    if (remaining > 0) {
      this.#activeTopics.set(topicID, remaining)
      return false
    }
    this.#activeTopics.delete(topicID)
    // A subscribe still unanswered is a holder the count does not show yet. The hub applies
    // requests in order, so an unsubscribe sent now lands after it and deafens that holder.
    if (this.#subscribingTopics.has(topicID)) return false
    this.#pendingRemovals.set(topicID, { generation: this.#topicGenerations.get(topicID) })
    return true
  }

  remove(topicID: string): Promise<void> {
    return this.#queueTopic(topicID, async () => {
      await this.#pacer.acquire(1)
      if (this.#isDisposed()) return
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

  flushRemovals(): void {
    if (this.#getClient() == null || this.#isDisposed()) return
    // Fixed snapshot outside readiness. Failures surface here and retry at the
    // next recovery without holding unrelated topics or the reconnect gate.
    for (const topicID of [...this.#pendingRemovals.keys()]) {
      void this.remove(topicID).catch((reason) => {
        this.#logger?.warn('hub-like deferred unsubscribe failed', {
          topicID,
          error: asHubError(reason),
        })
      })
    }
  }

  retain(topicID: string): void {
    this.#pendingRemovals.delete(topicID)
    this.#activeTopics.set(topicID, (this.#activeTopics.get(topicID) ?? 0) + 1)
  }

  clear(): void {
    this.#activeTopics.clear()
    this.#pendingRemovals.clear()
    this.#topicGenerations.clear()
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
    if (this.#isDisposed()) throw new Error('hub-like adapter disposed')
    const client = this.#getClient()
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
    if (this.#getClient() !== client)
      throw new Error('hub-like connection replaced during subscribe')
  }
}
