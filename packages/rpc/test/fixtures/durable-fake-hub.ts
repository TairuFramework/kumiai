import {
  HeadMismatchError,
  NotSubscribedError,
  RetentionExceededError,
  type StoredMessage,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import type {
  HubBaseReceiveParams,
  HubBaseSubscribeParams,
  HubBaseUnsubscribeParams,
  HubFetchTopicParams,
  HubFetchTopicResult,
  HubPublishParams,
  HubReceiveSubscription,
  LogHub,
} from '@kumiai/hub-tunnel'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_RETENTION, type FakeHubOptions } from '@kumiai/rpc-testing'

type Sink = {
  push: (message: StoredMessage) => void
  close: () => void
}

function formatSequenceID(counter: number): string {
  return String(counter).padStart(12, '0')
}

export class DurableFakeHub implements LogHub {
  #storeID = crypto.randomUUID()
  #seq = 0
  #log: Array<StoredMessage> = []
  #heads = new Map<string, string>()
  #removedThrough = new Map<string, string>()
  #topics = new Map<string, Set<string>>()
  #sinks = new Map<string, Sink>()
  #live = new Map<string, boolean>()
  #acked = new Map<string, Set<string>>()
  #publishRecords = new Map<string, string>()
  #logClass = new Set<string>()
  published: Array<StoredMessage> = []
  #maxRetention: number
  #maxDepth: number

  constructor(options: FakeHubOptions = {}) {
    this.#maxRetention = options.maxRetention ?? DEFAULT_MAX_RETENTION
    this.#maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  }

  async info(): Promise<{ storeID: string }> {
    return { storeID: this.#storeID }
  }

  subscribe({ subscriberDID, topicID, ...options }: HubBaseSubscribeParams): void | Promise<void> {
    options.ownerSignal?.throwIfAborted()
    if (options.requireBound !== undefined)
      throw new TopicNotBoundError('Topic is not bound to the expected chain')
    if (options.proof != null) {
      return options.proof().then(() => {
        throw new Error('This double does not support chain proofs')
      })
    }
    if (options?.retention != null && options.retention > this.#maxRetention) {
      throw new RetentionExceededError(
        `Requested retention of ${options.retention}s exceeds the maximum of ${this.#maxRetention}s`,
      )
    }
    let set = this.#topics.get(topicID)
    if (set == null) {
      set = new Set()
      this.#topics.set(topicID, set)
    }
    set.add(subscriberDID)
  }

  unsubscribe({ subscriberDID, topicID }: HubBaseUnsubscribeParams): void {
    const set = this.#topics.get(topicID)
    if (set == null) return
    set.delete(subscriberDID)
    if (set.size === 0) this.#topics.delete(topicID)
  }

  async publish(params: HubPublishParams): Promise<{ sequenceID: string }> {
    if (params.proof != null) await params.proof()
    if (params.node !== undefined || params.proof != null || params.transition != null) {
      throw new Error('This double does not support chain publishes')
    }
    if (params.publishID != null) {
      const accepted = this.#publishRecords.get(params.publishID)
      if (accepted !== undefined) return { sequenceID: accepted }
    }
    if (params.expectedHead !== undefined) {
      const head = this.#heads.get(params.topicID) ?? null
      if (head !== params.expectedHead) {
        throw new HeadMismatchError(
          `Publish to ${params.topicID} expected head ${params.expectedHead ?? 'null'}, but the head is ${head ?? 'null'}`,
        )
      }
    }
    const sequenceID = formatSequenceID(++this.#seq)
    if (params.publishID != null) this.#publishRecords.set(params.publishID, sequenceID)
    const message: StoredMessage = {
      sequenceID,
      senderDID: params.senderDID,
      topicID: params.topicID,
      payload: params.payload,
      ...(params.retain === 'log' ? { logPosition: sequenceID } : {}),
    }
    this.published.push(message)
    this.#log.push(message)
    if (params.retain === 'log') {
      this.#logClass.add(sequenceID)
      this.#heads.set(params.topicID, sequenceID)
      const topicLog = this.#log.filter(
        (m) => m.topicID === params.topicID && this.#logClass.has(m.sequenceID),
      )
      const excess = topicLog.length - this.#maxDepth
      if (excess > 0) {
        for (const message of topicLog.slice(0, excess)) this.#noteRemoval(params.topicID, message)
        const evicted = new Set(topicLog.slice(0, excess).map((m) => m.sequenceID))
        this.#log = this.#log.filter((m) => !evicted.has(m.sequenceID))
      }
    }
    for (const did of this.#topics.get(params.topicID) ?? []) {
      if (did === params.senderDID) continue
      if (this.#live.get(did)) this.#sinks.get(did)?.push(message)
    }
    return { sequenceID }
  }

  async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
    if (params.requireBound !== undefined)
      throw new TopicNotBoundError('Topic is not bound to the expected chain')
    if (params.proof != null) await params.proof()
    if (
      params.node !== undefined ||
      params.proof != null ||
      params.liveHead === true ||
      params.bound === true
    ) {
      throw new Error('This double does not support chain fetches')
    }
    if (!this.#topics.get(params.topicID)?.has(params.subscriberDID)) {
      throw new NotSubscribedError(
        `${params.subscriberDID} is not a subscriber of ${params.topicID}`,
      )
    }
    const log = this.#log.filter(
      (m) => m.topicID === params.topicID && this.#logClass.has(m.sequenceID),
    )
    const after = params.after
    const selected = after == null ? log : log.filter((m) => m.sequenceID > after)
    const messages = params.limit == null ? selected : selected.slice(0, params.limit)
    return {
      messages,
      head: this.#heads.get(params.topicID) ?? null,
      oldest: log[0]?.sequenceID ?? null,
      ...{
        gap:
          this.#removedThrough.has(params.topicID) &&
          (after == null || (this.#removedThrough.get(params.topicID) as string) > after),
      },
    }
  }

  #ack(subscriberDID: string, sequenceID: string): void {
    let set = this.#acked.get(subscriberDID)
    if (set == null) {
      set = new Set()
      this.#acked.set(subscriberDID, set)
    }
    set.add(sequenceID)
  }

  detach(subscriberDID: string): void {
    this.#live.set(subscriberDID, false)
  }

  reattach(subscriberDID: string): void {
    this.#live.set(subscriberDID, true)
  }

  redeliver(subscriberDID: string): void {
    const sink = this.#sinks.get(subscriberDID)
    if (sink == null) return
    const acked = this.#acked.get(subscriberDID) ?? new Set<string>()
    const subscribed = new Set(
      [...this.#topics].filter(([, dids]) => dids.has(subscriberDID)).map(([topic]) => topic),
    )
    for (const message of this.#log) {
      if (message.senderDID === subscriberDID) continue
      if (!subscribed.has(message.topicID)) continue
      if (acked.has(message.sequenceID)) continue
      sink.push(message)
    }
  }

  ackedCount(subscriberDID: string): number {
    return this.#acked.get(subscriberDID)?.size ?? 0
  }

  trim(topicID: string, before: string): void {
    for (const message of this.#log) {
      if (message.topicID === topicID && message.sequenceID < before)
        this.#noteRemoval(topicID, message)
    }
    this.#log = this.#log.filter((m) => m.topicID !== topicID || m.sequenceID >= before)
  }

  oldest(topicID: string): string | null {
    const log = this.#log.filter((m) => m.topicID === topicID && this.#logClass.has(m.sequenceID))
    return log.length > 0 ? (log[0] as StoredMessage).sequenceID : null
  }

  #noteRemoval(topicID: string, message: StoredMessage): void {
    if (!this.#logClass.has(message.sequenceID)) return
    const held = this.#removedThrough.get(topicID)
    if (held == null || message.sequenceID > held)
      this.#removedThrough.set(topicID, message.sequenceID)
  }

  head(topicID: string): string | null {
    return this.#heads.get(topicID) ?? null
  }

  receive({ subscriberDID }: HubBaseReceiveParams): HubReceiveSubscription {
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
    }
    this.#sinks.set(subscriberDID, sink)
    this.#live.set(subscriberDID, true)
    const remove = () => {
      sink.close()
      if (this.#sinks.get(subscriberDID) === sink) this.#sinks.delete(subscriberDID)
    }
    const iterator: AsyncIterator<StoredMessage> = {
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
      [Symbol.asyncIterator]: () => iterator,
      return: remove,
      ack: (sequenceID: string) => this.#ack(subscriberDID, sequenceID),
    }
  }

  subscriberCount(topicID: string): number {
    return this.#topics.get(topicID)?.size ?? 0
  }
}
