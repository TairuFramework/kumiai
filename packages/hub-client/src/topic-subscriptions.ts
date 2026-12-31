import type { Client } from '@enkaku/client'
import { type HubProtocol, TopicNotBoundError } from '@kumiai/hub-protocol'
import type { HubSubscribeOptions } from '@kumiai/hub-tunnel'
import { createKeyedQueue, onAbort } from '@sozai/async'
import type { Logger } from '@sozai/log'

import { checkHubCall } from './checks.js'
import { HubClientErrors } from './error-registry.js'
import { HubProtocolError } from './errors.js'
import {
  isHTTPFailure,
  isHubReply,
  isPermanentSubscribeFailure,
  isReplyAuthenticationFailure,
  isRequestTimeout,
} from './hub-errors.js'
import type {
  AssertCurrentParams,
  HubConnectionRequestParams,
  RunHubConnectionRequest,
} from './hub-like-types.js'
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
  runOnConnection?: RunHubConnectionRequest
}

type Retain = { options: HubSubscribeOptions; held: boolean; detach: () => void }

export class TopicSubscriptions {
  #work = new Set<Promise<unknown>>()
  #pacer: RequestPacer
  #signal: AbortSignal
  #getClient: () => Client<HubProtocol> | null
  #getConnection: () => number
  #isDisposed: () => boolean
  #runOnConnection?: RunHubConnectionRequest
  #logger?: Logger
  #activeTopics = new Map<string, number>()
  #legacyRecovery = new Map<string, HubSubscribeOptions>()
  #retains = new Map<string, Array<Retain>>()
  #pendingRemovals = new Map<
    string,
    { generation?: string; failedClient?: Client<HubProtocol>; error?: unknown }
  >()
  #topicGenerations = new Map<string, string>()
  #forgottenTopics = new Set<string>()
  #topicOperations = createKeyedQueue<string>()
  #subscribingTopics = new Map<string, number>()

  constructor(params: TopicSubscriptionsParams) {
    this.#pacer = params.pacer
    this.#signal = params.signal
    this.#getClient = params.getClient
    this.#getConnection = params.getConnection
    this.#isDisposed = params.isDisposed
    this.#logger = params.logger
    this.#runOnConnection = params.runOnConnection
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

  #assertCurrent({ client, connection, sent = false }: AssertCurrentParams): void {
    if (
      this.#isDisposed() ||
      this.#signal.aborted ||
      this.#getClient() !== client ||
      this.#getConnection() !== connection
    ) {
      throw HubClientErrors.create(sent ? 'HUB_REQUEST_INTERRUPTED' : 'HUB_CONNECTION_REPLACED', {
        message: 'hub-like connection replaced during subscribe',
      })
    }
  }

  #request<Result>(params: HubConnectionRequestParams<Result>): Promise<Result> {
    const request = () => {
      this.#assertCurrent({ client: params.client, connection: params.connection })
      return params.request()
    }
    return this.#runOnConnection == null
      ? Promise.resolve(request())
      : this.#runOnConnection({ ...params, request })
  }

  topics(): Array<string> {
    return [...this.#activeTopics.keys()]
  }

  has(topicID: string): boolean {
    return this.#activeTopics.has(topicID)
  }

  isSubscribing(topicID: string): boolean {
    return this.#subscribingTopics.has(topicID)
  }

  forget(topicID: string): void {
    if (!this.#topicGenerations.has(topicID)) this.#forgottenTopics.add(topicID)
    this.#pendingRemovals.delete(topicID)
    this.#activeTopics.delete(topicID)
    this.#legacyRecovery.delete(topicID)
    for (const record of this.#retains.get(topicID) ?? []) record.detach()
    this.#retains.delete(topicID)
  }

  resubscribe(topicID: string, onAttempt?: (topicID: string) => void): Promise<void> {
    if (this.#getClient() == null && !this.#isDisposed()) return Promise.resolve()
    const client = this.#topicClient()
    const connection = this.#getConnection()
    return this.#topicOperations.run(topicID, () =>
      pacedRequest({
        pacer: this.#pacer,
        signal: this.#signal,
        request: async () => {
          this.#assertCurrent({ client, connection })
          if (this.#activeTopics.has(topicID)) {
            onAttempt?.(topicID)
            await this.#subscribeTopic({
              client,
              connection,
              topicID,
              options: this.#options(topicID),
            })
          }
        },
      }),
    )
  }

  async subscribe(topicID: string, options?: HubSubscribeOptions): Promise<boolean> {
    const client = this.#topicClient()
    const connection = this.#getConnection()
    options?.ownerSignal?.throwIfAborted()
    let record: Retain | undefined
    this.#subscribingTopics.set(topicID, (this.#subscribingTopics.get(topicID) ?? 0) + 1)
    try {
      await this.#topicOperations.run(topicID, async () => {
        record = this.#addRetain(topicID, options)
        this.#pendingRemovals.delete(topicID)
        await pacedRequest({
          pacer: this.#pacer,
          signal: this.#signal,
          request: async () => {
            this.#assertCurrent({ client, connection })
            if (options?.ownerSignal?.aborted) return
            if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) {
              await this.#subscribeTopic({
                client,
                connection,
                topicID,
                options: this.#options(topicID),
              })
            }
          },
        })
      })
      this.#assertCurrent({ client, connection, sent: true })
      if (record != null && this.#retains.get(topicID)?.includes(record)) {
        record.held = true
        this.#activeTopics.set(topicID, (this.#activeTopics.get(topicID) ?? 0) + 1)
      }
      return true
    } catch (error) {
      const localConflict = error instanceof TopicNotBoundError
      const requestFailure =
        !localConflict &&
        (isHubReply(error) ||
          isHTTPFailure(error) ||
          isReplyAuthenticationFailure(error) ||
          isRequestTimeout(error) ||
          error instanceof HubProtocolError)
      if (
        isSubscriptionProofFailure(error) ||
        requestFailure ||
        localConflict ||
        options?.ownerSignal?.aborted
      ) {
        if (record != null) this.#dropRetain(topicID, record)
      }
      if (options?.ownerSignal?.aborted) throw options.ownerSignal.reason
      if (isSubscriptionProofFailure(error)) throw error.error
      if (localConflict) throw error
      if (!requestFailure) {
        if (record != null && this.#retains.get(topicID)?.includes(record)) this.#armTopic(topicID)
        this.#logger?.debug('hub-like subscribe deferred to the next connection', {
          topicID,
          error,
        })
        return false
      }
      if (isPermanentSubscribeFailure(error) && !this.#topicGenerations.has(topicID)) {
        this.#forgottenTopics.add(topicID)
      }
      if (!isPermanentSubscribeFailure(error)) {
        if (options?.ownerSignal == null) {
          this.#legacyRecovery.set(topicID, record?.options ?? options ?? {})
          this.#armTopic(topicID)
        }
      }
      throw error
    } finally {
      const subscribing = (this.#subscribingTopics.get(topicID) ?? 0) - 1
      if (subscribing > 0) {
        this.#subscribingTopics.set(topicID, subscribing)
      } else {
        this.#subscribingTopics.delete(topicID)
      }
    }
  }

  release(topicID: string, ownerSignal?: AbortSignal): boolean {
    const records = this.#retains.get(topicID)
    if (
      this.#forgottenTopics.has(topicID) &&
      !this.#topicGenerations.has(topicID) &&
      (records?.length ?? 0) === 0
    ) {
      return false
    }
    const record =
      records?.find((entry) => entry.held && entry.options.ownerSignal === ownerSignal) ??
      records?.find((entry) => entry.options.ownerSignal === ownerSignal)
    if (ownerSignal != null && record == null) return false
    if (ownerSignal == null) this.#legacyRecovery.delete(topicID)
    for (const deferred of records?.filter(
      (entry) => entry !== record && !entry.held && entry.options.ownerSignal === ownerSignal,
    ) ?? []) {
      this.#dropRetain(topicID, deferred)
    }
    if (record == null) {
      const consumed = records?.find((entry) => entry.held)
      if (consumed != null) consumed.held = false
      const remaining = Math.max(0, (this.#activeTopics.get(topicID) ?? 0) - 1)
      this.#activeTopics.set(topicID, remaining)
    }
    if (record != null) this.#dropRetain(topicID, record)
    const remaining = this.#activeTopics.get(topicID) ?? 0
    if (remaining > 0 || (records?.length ?? 0) > 0 || this.#legacyRecovery.has(topicID)) {
      this.#activeTopics.set(topicID, remaining)
      return false
    }
    this.#activeTopics.delete(topicID)
    this.#legacyRecovery.delete(topicID)
    if (this.#subscribingTopics.has(topicID)) return false
    for (const record of this.#retains.get(topicID) ?? []) record.detach()
    this.#retains.delete(topicID)
    this.#pendingRemovals.set(topicID, { generation: this.#topicGenerations.get(topicID) })
    return true
  }

  remove(topicID: string): Promise<void> {
    if (this.#getClient() == null && !this.#isDisposed()) return Promise.resolve()
    const client = this.#topicClient()
    const connection = this.#getConnection()
    return this.#topicOperations.run(topicID, async () => {
      if (!(await this.#acquire()) || this.#isDisposed()) return
      if (this.#activeTopics.has(topicID) || this.#subscribingTopics.has(topicID)) return
      const removal = this.#pendingRemovals.get(topicID)
      if (removal == null) return
      this.#assertCurrent({ client, connection })
      if (removal.failedClient === client) throw removal.error
      this.#pendingRemovals.delete(topicID)
      try {
        if (removal.generation == null) {
          const { generation } = await this.#request({
            client,
            connection,
            request: () => checkHubCall(client.request('hub/v1/subscribe', { param: { topicID } })),
          })
          this.#assertCurrent({ client, connection, sent: true })
          removal.generation = generation
          this.#topicGenerations.set(topicID, generation)
          this.#forgottenTopics.delete(topicID)
          if (!(await this.#acquire())) return
          this.#assertCurrent({ client, connection, sent: true })
        }
        await this.#request({
          client,
          connection,
          request: () =>
            checkHubCall(
              client.request('hub/v1/unsubscribe', {
                param: { topicID, expectedGeneration: removal.generation },
              }),
            ),
        })
        this.#assertCurrent({ client, connection, sent: true })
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
          error: reason,
        })
      })
    }
  }

  retain(topicID: string, options?: HubSubscribeOptions): void {
    const record = this.#addRetain(topicID, options)
    this.#pendingRemovals.delete(topicID)
    if (!this.#retains.get(topicID)?.includes(record)) return
    record.held = true
    this.#activeTopics.set(topicID, (this.#activeTopics.get(topicID) ?? 0) + 1)
  }

  #options(topicID: string): HubSubscribeOptions | undefined {
    return this.#retains.get(topicID)?.at(-1)?.options ?? this.#legacyRecovery.get(topicID)
  }

  #addRetain(topicID: string, options?: HubSubscribeOptions): Retain {
    options?.ownerSignal?.throwIfAborted()
    this.#forgottenTopics.delete(topicID)
    const previous = this.#options(topicID)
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
    }
    const record: Retain = {
      options: retained,
      held: false,
      detach: onAbort(retained.ownerSignal, () => this.#dropRetain(topicID, record)),
    }
    const records = this.#retains.get(topicID) ?? []
    records.push(record)
    this.#retains.set(topicID, records)
    return record
  }

  #dropRetain(topicID: string, record: Retain): void {
    const records = this.#retains.get(topicID)
    const index = records?.indexOf(record) ?? -1
    if (records == null || index === -1) return
    records.splice(index, 1)
    record.detach()
    if (record.held) {
      const remaining = (this.#activeTopics.get(topicID) ?? 0) - 1
      if (remaining > 0) this.#activeTopics.set(topicID, remaining)
      else if (records.length > 0) this.#activeTopics.set(topicID, 0)
      else this.#activeTopics.delete(topicID)
    }
    if (records.length === 0) {
      this.#retains.delete(topicID)
      this.#activeTopics.delete(topicID)
    }
    if (this.#legacyRecovery.has(topicID)) this.#armTopic(topicID)
  }

  clear(): void {
    this.#activeTopics.clear()
    for (const records of this.#retains.values()) {
      for (const record of records) record.detach()
    }
    this.#retains.clear()
    this.#legacyRecovery.clear()
    this.#pendingRemovals.clear()
    this.#topicGenerations.clear()
    this.#forgottenTopics.clear()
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
    this.#assertCurrent({ client, connection })
    const before = this.#pendingRemovals.get(topicID)
    let proof: string | undefined
    try {
      proof = await options?.proof?.()
    } catch (error) {
      throw { type: PROOF_FAILURE, error } satisfies SubscriptionProofFailure
    }
    this.#assertCurrent({ client, connection })
    const { generation } = await this.#request({
      client,
      connection,
      request: () =>
        checkHubCall(
          client.request('hub/v1/subscribe', {
            param: {
              topicID,
              requireBound: options?.requireBound,
              retention: options?.retention,
              ...(proof != null ? { proof } : {}),
            },
          }),
        ),
    })
    this.#assertCurrent({ client, connection, sent: true })
    this.#topicGenerations.set(topicID, generation)
    this.#forgottenTopics.delete(topicID)
    const removal = this.#pendingRemovals.get(topicID)
    if (removal != null && removal !== before) removal.generation = generation
  }
}
