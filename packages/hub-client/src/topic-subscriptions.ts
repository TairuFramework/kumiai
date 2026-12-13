import { type Client, RequestError, ServerAuthenticationError } from '@enkaku/client'
import { type HubProtocol, TopicNotBoundError } from '@kumiai/hub-protocol'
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
  getConnection: () => number
  isDisposed: () => boolean
  logger?: Logger
}

export class TopicSubscriptions {
  #work = new Set<Promise<unknown>>()
  #pacer: RequestPacer
  #signal: AbortSignal
  #getClient: () => Client<HubProtocol> | null
  #getConnection: () => number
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
    this.#getConnection = params.getConnection
    this.#isDisposed = params.isDisposed
    this.#logger = params.logger
    this.resubscribe = this.#tracked(this.resubscribe.bind(this))
    this.subscribe = this.#tracked(this.subscribe.bind(this))
    this.remove = this.#tracked(this.remove.bind(this))
  }

  #tracked<Args extends Array<unknown>, Result>(
    operation: (...args: Args) => Promise<Result>,
  ): (...args: Args) => Promise<Result> {
    return (...args) => {
      const task = operation(...args)
      this.#work.add(task)
      void task.finally(() => this.#work.delete(task)).catch(() => {})
      return task
    }
  }

  async drained(): Promise<void> {
    while (this.#work.size > 0) await Promise.allSettled([...this.#work])
  }

  #assertCurrent(client: Client<HubProtocol>, connection: number): void {
    if (
      this.#isDisposed() ||
      this.#signal.aborted ||
      this.#getClient() !== client ||
      this.#getConnection() !== connection
    ) {
      throw new Error('hub-like connection replaced during subscribe')
    }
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
    const client = this.#topicClient()
    const connection = this.#getConnection()
    return this.#topicOperations.run(topicID, () =>
      pacedRequest({
        pacer: this.#pacer,
        signal: this.#signal,
        request: async () => {
          this.#assertCurrent(client, connection)
          if (this.#activeTopics.has(topicID)) {
            onAttempt?.(topicID)
            await this.#subscribeTopic({
              client,
              connection,
              topicID,
              options: this.#topicOptions.get(topicID),
            })
          }
        },
      }),
    )
  }

  async subscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    const client = this.#topicClient()
    const connection = this.#getConnection()
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      await this.#topicOperations.run(topicID, async () => {
        const previousOptions = this.#topicOptions.get(topicID)
        const retainedOptions = this.#retainOptions(topicID, options)
        this.#pendingRemovals.delete(topicID)
        try {
          await pacedRequest({
            pacer: this.#pacer,
            signal: this.#signal,
            request: async () => {
              this.#assertCurrent(client, connection)
              if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) {
                await this.#subscribeTopic({
                  client,
                  connection,
                  topicID,
                  options: retainedOptions,
                })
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
      this.#assertCurrent(client, connection)
      this.retain(topicID, options)
      return true
    } catch (error) {
      if (isSubscriptionProofFailure(error)) throw error.error
      if (error instanceof TopicNotBoundError) throw error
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
    const client = this.#topicClient()
    const connection = this.#getConnection()
    return this.#topicOperations.run(topicID, async () => {
      if (!(await this.#acquire()) || this.#isDisposed()) return
      if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) return
      const removal = this.#pendingRemovals.get(topicID)
      if (removal == null) return
      this.#assertCurrent(client, connection)
      if (removal.failedClient === client) throw removal.error
      this.#pendingRemovals.delete(topicID)
      try {
        if (removal.generation == null) {
          const { generation } = await client.request('hub/v1/subscribe', { param: { topicID } })
          this.#assertCurrent(client, connection)
          removal.generation = generation
          this.#topicGenerations.set(topicID, generation)
          if (!(await this.#acquire())) return
          this.#assertCurrent(client, connection)
        }
        await client.request('hub/v1/unsubscribe', {
          param: { topicID, expectedGeneration: removal.generation },
        })
        this.#assertCurrent(client, connection)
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
    if (
      previous?.requireBound != null &&
      options?.requireBound != null &&
      previous.requireBound !== options.requireBound
    ) {
      throw new TopicNotBoundError('Conflicting expected chain for retained topic')
    }
    const retained = {
      ...options,
      ...(previous?.requireBound == null ? {} : { requireBound: previous.requireBound }),
      ...(previous?.proof == null ? {} : { proof: previous.proof }),
    }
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

  async #subscribeTopic({
    client,
    connection,
    topicID,
    options,
  }: {
    client: Client<HubProtocol>
    connection: number
    topicID: string
    options?: HubSubscribeOptions
  }): Promise<void> {
    this.#assertCurrent(client, connection)
    const before = this.#pendingRemovals.get(topicID)
    let proof: string | undefined
    try {
      proof = await options?.proof?.()
    } catch (error) {
      throw { type: PROOF_FAILURE, error } satisfies SubscriptionProofFailure
    }
    this.#assertCurrent(client, connection)
    const { generation } = await client.request('hub/v1/subscribe', {
      param: {
        topicID,
        requireBound: options?.requireBound,
        retention: options?.retention,
        ...(proof != null ? { proof } : {}),
      },
    })
    this.#assertCurrent(client, connection)
    this.#topicGenerations.set(topicID, generation)
    const removal = this.#pendingRemovals.get(topicID)
    if (removal != null && removal !== before) removal.generation = generation
  }
}
