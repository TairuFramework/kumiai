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

type Sink = {
  push: (message: StoredMessage) => void
  close: () => void
}

function formatSequenceID(counter: number): string {
  return String(counter).padStart(12, '0')
}

export const DEFAULT_MAX_RETENTION = 2_592_000

export const DEFAULT_MAX_DEPTH = 1000

export type FakeHubOptions = {
  maxRetention?: number
  maxDepth?: number
}

export class FakeHub implements LogHub {
  #storeID = crypto.randomUUID()
  #sequence = 0
  #topics = new Map<string, Set<string>>()
  #sinks = new Map<string, Set<Sink>>()
  #logs = new Map<string, Array<StoredMessage>>()
  #heads = new Map<string, string>()
  #removedThrough = new Map<string, string>()
  #logClass = new Set<string>()
  #publishRecords = new Map<string, string>()
  #retention = new Map<string, number | undefined>()
  #senderLie: ((message: StoredMessage, readerDID: string) => string) | undefined
  #acceptsAnyHead = false
  #hidden = new Map<string, Set<string>>()
  #belowCursor = new Map<string, Set<string>>()
  published: Array<StoredMessage> = []

  async info(): Promise<{ storeID: string }> {
    return { storeID: this.#storeID }
  }

  lieAboutSender(fn: (message: StoredMessage, readerDID: string) => string): void {
    this.#senderLie = fn
  }

  acceptAtAnyHead(): void {
    this.#acceptsAnyHead = true
  }

  hideFrom(readerDID: string, sequenceID: string): void {
    let set = this.#hidden.get(readerDID)
    if (set == null) {
      set = new Set()
      this.#hidden.set(readerDID, set)
    }
    set.add(sequenceID)
  }

  revealTo(readerDID: string, sequenceID: string): void {
    this.#hidden.get(readerDID)?.delete(sequenceID)
    let set = this.#belowCursor.get(readerDID)
    if (set == null) {
      set = new Set()
      this.#belowCursor.set(readerDID, set)
    }
    set.add(sequenceID)
  }

  #asReadBy(message: StoredMessage, readerDID: string): StoredMessage {
    if (this.#senderLie == null) return message
    return { ...message, senderDID: this.#senderLie(message, readerDID) }
  }

  #maxRetention: number
  #maxDepth: number
  #transientFailures = new Map<string, number>()
  #permanentRefusals = new Map<string, Error>()
  #subscribeAttempts = new Map<string, number>()

  constructor(options: FakeHubOptions = {}) {
    this.#maxRetention = options.maxRetention ?? DEFAULT_MAX_RETENTION
    this.#maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  }

  failSubscribeOnce(topicID: string, count = 1): void {
    this.#transientFailures.set(topicID, (this.#transientFailures.get(topicID) ?? 0) + count)
  }

  refuseSubscribeWith(topicID: string, error: Error): void {
    this.#permanentRefusals.set(topicID, error)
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
    this.#subscribeAttempts.set(topicID, (this.#subscribeAttempts.get(topicID) ?? 0) + 1)
    const pending = this.#transientFailures.get(topicID) ?? 0
    if (pending > 0) {
      this.#transientFailures.set(topicID, pending - 1)
      throw new Error(`FakeHub: subscribe to ${topicID} failed (injected transport failure)`)
    }
    const refusal = this.#permanentRefusals.get(topicID)
    if (refusal != null) {
      this.#permanentRefusals.delete(topicID)
      throw refusal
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
    this.#retention.set(topicID, options?.retention)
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

    if (params.expectedHead !== undefined && !this.#acceptsAnyHead) {
      const head = this.#heads.get(params.topicID) ?? null
      if (head !== params.expectedHead) {
        throw new HeadMismatchError(
          `Publish to ${params.topicID} expected head ${params.expectedHead ?? 'null'}, but the head is ${head ?? 'null'}`,
        )
      }
    }

    const sequenceID = formatSequenceID(++this.#sequence)
    if (params.publishID != null) this.#publishRecords.set(params.publishID, sequenceID)
    const message: StoredMessage = {
      sequenceID,
      senderDID: params.senderDID,
      topicID: params.topicID,
      payload: params.payload,
      ...(params.retain === 'log' ? { logPosition: sequenceID } : {}),
    }
    this.published.push(message)

    let log = this.#logs.get(params.topicID)
    if (log == null) {
      log = []
      this.#logs.set(params.topicID, log)
    }
    log.push(message)

    if (params.retain === 'log') {
      this.#logClass.add(sequenceID)
      this.#heads.set(params.topicID, sequenceID)

      let logDepth = log.reduce(
        (count, m) => (this.#logClass.has(m.sequenceID) ? count + 1 : count),
        0,
      )
      while (logDepth > this.#maxDepth) {
        const index = log.findIndex((m) => this.#logClass.has(m.sequenceID))
        if (index === -1) break
        this.#noteRemoval(params.topicID, log[index] as StoredMessage)
        log.splice(index, 1)
        logDepth--
      }
    }

    for (const did of [...(this.#topics.get(params.topicID) ?? [])]) {
      if (did === params.senderDID) continue

      if (this.#hidden.get(did)?.has(sequenceID) === true) continue
      const asRead = this.#asReadBy(message, did)
      for (const sink of this.#sinks.get(did) ?? []) sink.push(asRead)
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

    const log = (this.#logs.get(params.topicID) ?? []).filter((m) =>
      this.#logClass.has(m.sequenceID),
    )
    const after = params.after

    const hidden = this.#hidden.get(params.subscriberDID)
    const belowCursor = this.#belowCursor.get(params.subscriberDID)
    const visible = hidden == null ? log : log.filter((m) => !hidden.has(m.sequenceID))
    const selected = visible.filter(
      (m) => after == null || m.sequenceID > after || belowCursor?.has(m.sequenceID) === true,
    )
    const messages = (params.limit == null ? selected : selected.slice(0, params.limit)).map((m) =>
      this.#asReadBy(m, params.subscriberDID),
    )

    for (const message of messages) belowCursor?.delete(message.sequenceID)
    return {
      messages: [...messages],
      head:
        after != null && hidden?.has(this.#heads.get(params.topicID) ?? '') === true
          ? (visible.at(-1)?.sequenceID ?? null)
          : (this.#heads.get(params.topicID) ?? null),
      oldest: log[0]?.sequenceID ?? null,
      ...{
        gap:
          this.#removedThrough.has(params.topicID) &&
          (after == null || (this.#removedThrough.get(params.topicID) as string) > after),
      },
    }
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
    let set = this.#sinks.get(subscriberDID)
    if (set == null) {
      set = new Set()
      this.#sinks.set(subscriberDID, set)
    }
    set.add(sink)
    const remove = () => {
      sink.close()
      this.#sinks.get(subscriberDID)?.delete(sink)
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
    return { [Symbol.asyncIterator]: () => iterator, return: remove }
  }

  subscriberCount(topicID: string): number {
    return this.#topics.get(topicID)?.size ?? 0
  }

  trim(topicID: string, before: string): void {
    const log = this.#logs.get(topicID)
    if (log == null) return
    for (const message of log) {
      if (message.sequenceID < before) this.#noteRemoval(topicID, message)
    }
    this.#logs.set(
      topicID,
      log.filter((message) => message.sequenceID >= before),
    )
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

  subscribeAttempts(topicID: string): number {
    return this.#subscribeAttempts.get(topicID) ?? 0
  }

  requestedRetention(topicID: string): number | undefined {
    return this.#retention.get(topicID)
  }
}
