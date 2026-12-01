import { type Client, RequestError } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubSubscribeOptions } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'

import { asHubError, isPermanentSubscribeFailure } from './hub-errors.js'
import { pacedRequest } from './paced-request.js'
import type { RequestPacer } from './request-pacer.js'

export type TopicSubscriptionsParams = {
  pacer: RequestPacer
  signal: AbortSignal
  getClient: () => Client<HubProtocol> | null
  isDisposed: () => boolean
  logger?: Logger
}

/** The device's hub topics: holders, in-flight subscribes, generation fences, deferred releases. */
export class TopicSubscriptions {
  #pacer: RequestPacer
  #signal: AbortSignal
  #getClient: () => Client<HubProtocol> | null
  #isDisposed: () => boolean
  #logger?: Logger

  // Refcounted: several holders share a topic, and the first unsubscribe must not deafen the rest.
  #activeTopics = new Map<string, number>()
  // Failed or offline releases retry once on the next recovery.
  #pendingRemovals = new Map<
    string,
    { generation?: string; failedClient?: Client<HubProtocol>; error?: unknown }
  >()
  #topicGenerations = new Map<string, string>()
  #topicOperations = new Map<string, Promise<void>>()
  // Unanswered subscribes, not yet counted: a release must not unsubscribe a topic one is taking.
  #subscribingTopics = new Map<string, number>()

  constructor(params: TopicSubscriptionsParams) {
    this.#pacer = params.pacer
    this.#signal = params.signal
    this.#getClient = params.getClient
    this.#isDisposed = params.isDisposed
    this.#logger = params.logger
  }

  topics(): Array<string> {
    return [...this.#activeTopics.keys()]
  }

  has(topicID: string): boolean {
    return this.#activeTopics.has(topicID)
  }

  forget(topicID: string): void {
    this.#activeTopics.delete(topicID)
  }

  /** `onAttempt` runs only if the topic is still registered when its turn comes. */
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

  /** True once accepted; false on a transport failure, leaving the topic armed; rejects on a refusal. */
  async subscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      // A queued removal must see this newer subscribe.
      this.#pendingRemovals.delete(topicID)
      await this.#queueTopic(topicID, () =>
        pacedRequest(this.#pacer, this.#signal, async () => {
          if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) {
            await this.#subscribeTopic(topicID, options)
          }
        }),
      )
    } catch (error) {
      // A transient failure stays registered so the reconnect re-issues it; a permanent refusal
      // must not, or every reconnect asks again. Classified on the REBUILT error (code to class).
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
        // Armed, NOT retained: a caller told it failed will never unsubscribe, so counting it
        // leaves a count no unsubscribe drains and the hub is never told.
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

  /** True when the last holder left and `remove` must tell the hub. */
  release(topicID: string): boolean {
    const remaining = (this.#activeTopics.get(topicID) ?? 0) - 1
    if (remaining > 0) {
      this.#activeTopics.set(topicID, remaining)
      return false
    }
    this.#activeTopics.delete(topicID)
    // The hub applies requests in order: an unsubscribe now would deafen an unanswered subscribe.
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
          // Claim inherited membership first, so the unsubscribe carries a fence.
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
    // Fixed snapshot; failures retry next recovery without holding other topics or the gate.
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

  /** Register for re-issue without counting a holder; the first `unsubscribe` releases it. */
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
