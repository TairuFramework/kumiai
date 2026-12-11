import { type Client, RequestError, ServerAuthenticationError } from '@enkaku/client'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { HubSubscribeOptions } from '@kumiai/hub-tunnel'
import { createKeyedQueue } from '@sozai/async'
import type { Logger } from '@sozai/log'

import { asHubError, isPermanentSubscribeFailure } from './hub-errors.js'
import { pacedRequest } from './paced-request.js'
import type { RequestPacer } from './request-pacer.js'

const PROOF_FAILURE = Symbol('subscription proof failure')

type SubscriptionProofFailure = {
  type: typeof PROOF_FAILURE
  error: unknown
}

export function isSubscriptionProofFailure(error: unknown): error is SubscriptionProofFailure {
  return (
    typeof error === 'object' && error != null && 'type' in error && error.type === PROOF_FAILURE
  )
}

export type TopicSubscriptionsParams = {
  pacer: RequestPacer
  signal: AbortSignal
  getClient: () => Client<HubProtocol> | null
  isDisposed: () => boolean
  logger?: Logger
}

export class TopicSubscriptions {
  #pacer: RequestPacer
  #signal: AbortSignal
  #getClient: () => Client<HubProtocol> | null
  #isDisposed: () => boolean
  #logger?: Logger
  #activeTopics = new Map<string, number>()
  #topicOptions = new Map<string, HubSubscribeOptions | undefined>()
  #pendingRemovals = new Map<
    string,
    { generation?: string; failedClient?: Client<HubProtocol>; error?: unknown }
  >()
  #topicGenerations = new Map<string, string>()
  #topicOperations = createKeyedQueue<string>()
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
    this.#topicOptions.delete(topicID)
  }

  resubscribe(topicID: string, onAttempt?: (topicID: string) => void): Promise<void> {
    return this.#topicOperations.run(topicID, () =>
      pacedRequest({
        pacer: this.#pacer,
        signal: this.#signal,
        request: async () => {
          if (this.#activeTopics.has(topicID)) {
            onAttempt?.(topicID)
            await this.#subscribeTopic(topicID, this.#topicOptions.get(topicID))
          }
        },
      }),
    )
  }

  async subscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      this.#pendingRemovals.delete(topicID)
      await this.#topicOperations.run(topicID, async () => {
        const previousOptions = this.#topicOptions.get(topicID)
        const retainedOptions = this.#retainOptions(topicID, options)
        try {
          await pacedRequest({
            pacer: this.#pacer,
            signal: this.#signal,
            request: async () => {
              if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) {
                await this.#subscribeTopic(topicID, retainedOptions)
              }
            },
          })
        } catch (error) {
          if (
            (isSubscriptionProofFailure(error) ||
              (error instanceof RequestError && isPermanentSubscribeFailure(asHubError(error)))) &&
            this.#topicOptions.get(topicID) === retainedOptions
          ) {
            this.#topicOptions.set(topicID, previousOptions)
          }
          throw error
        }
      })
      this.retain(topicID, options)
      return true
    } catch (error) {
      if (isSubscriptionProofFailure(error)) throw error.error
      const hubError = asHubError(error)
      if (error instanceof ServerAuthenticationError) {
        this.#armTopic(topicID)
        throw error
      }
      if (!(error instanceof RequestError)) {
        this.#armTopic(topicID)
        this.#logger?.debug('hub-like subscribe deferred to the next connection', {
          topicID,
          error,
        })
        return false
      }
      if (!isPermanentSubscribeFailure(hubError)) {
        this.#armTopic(topicID)
      }
      throw hubError
    } finally {
      const subscribing = (this.#subscribingTopics.get(topicID) ?? 0) - 1
      if (subscribing > 0) {
        this.#subscribingTopics.set(topicID, subscribing)
      } else {
        this.#subscribingTopics.delete(topicID)
        if (!this.#activeTopics.has(topicID)) this.#topicOptions.delete(topicID)
      }
    }
  }

  release(topicID: string): boolean {
    const remaining = (this.#activeTopics.get(topicID) ?? 0) - 1
    if (remaining > 0) {
      this.#activeTopics.set(topicID, remaining)
      return false
    }
    this.#activeTopics.delete(topicID)
    if (this.#subscribingTopics.has(topicID)) return false
    this.#topicOptions.delete(topicID)
    this.#pendingRemovals.set(topicID, { generation: this.#topicGenerations.get(topicID) })
    return true
  }

  remove(topicID: string): Promise<void> {
    return this.#topicOperations.run(topicID, async () => {
      if (!(await this.#acquire()) || this.#isDisposed()) return
      if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) return
      const removal = this.#pendingRemovals.get(topicID)
      if (removal == null) return
      let client = this.#topicClient()
      if (removal.failedClient === client) throw removal.error
      this.#pendingRemovals.delete(topicID)
      try {
        if (removal.generation == null) {
          const { generation } = await client.request('hub/v1/subscribe', { param: { topicID } })
          removal.generation = generation
          this.#topicGenerations.set(topicID, generation)
          if (!(await this.#acquire())) return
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
    for (const topicID of [...this.#pendingRemovals.keys()]) {
      void this.remove(topicID).catch((reason) => {
        this.#logger?.warn('hub-like deferred unsubscribe failed', {
          topicID,
          error: asHubError(reason),
        })
      })
    }
  }

  retain(topicID: string, options?: HubSubscribeOptions): void {
    this.#retainOptions(topicID, options)
    this.#pendingRemovals.delete(topicID)
    this.#activeTopics.set(topicID, (this.#activeTopics.get(topicID) ?? 0) + 1)
  }

  #retainOptions(topicID: string, options?: HubSubscribeOptions): HubSubscribeOptions | undefined {
    const previous = this.#topicOptions.get(topicID)
    const retained = previous?.proof == null ? options : { ...options, proof: previous.proof }
    this.#topicOptions.set(topicID, retained)
    return retained
  }

  clear(): void {
    this.#activeTopics.clear()
    this.#topicOptions.clear()
    this.#pendingRemovals.clear()
    this.#topicGenerations.clear()
  }

  #armTopic(topicID: string): void {
    this.#pendingRemovals.delete(topicID)
    if (!this.#activeTopics.has(topicID)) {
      this.#activeTopics.set(topicID, 0)
    }
  }

  #acquire(): Promise<boolean> {
    return this.#pacer.acquire(1, this.#signal).then(
      () => true,
      (error: unknown) => {
        if (this.#signal.aborted) return false
        throw error
      },
    )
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
    let proof: string | undefined
    try {
      proof = await options?.proof?.()
    } catch (error) {
      throw { type: PROOF_FAILURE, error } satisfies SubscriptionProofFailure
    }
    if (this.#getClient() !== client)
      throw new Error('hub-like connection replaced during subscribe')
    const { generation } = await client.request('hub/v1/subscribe', {
      param: { topicID, retention: options?.retention, ...(proof != null ? { proof } : {}) },
    })
    this.#topicGenerations.set(topicID, generation)
    const removal = this.#pendingRemovals.get(topicID)
    if (removal != null && removal !== before) removal.generation = generation
    if (this.#getClient() !== client)
      throw new Error('hub-like connection replaced during subscribe')
  }
}
