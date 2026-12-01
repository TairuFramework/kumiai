import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'

import type { DeviceHubReceiveOptions } from './hub-like-types.js'

type DoneResult = IteratorResult<StoredMessage>

/**
 * One receive subscriber: its own queue and a single parked waiter, surviving reconnects.
 *
 * Filters by sender and topic here, not in an iterator wrapper: a wrapper calling `next()` takes
 * the one waiter slot from the consumer and starves a directed session even when it drops nothing.
 */
class ReceiveSink {
  #queue: Array<StoredMessage> = []
  #waiter: ((result: DoneResult) => void) | null = null
  #stopped = false
  #senderDID: string | undefined
  #topicID: string | undefined

  constructor(options?: DeviceHubReceiveOptions) {
    // A peer:4 sender attested by its long form must match its short-form route DID.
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
    const waiter = defer<DoneResult>()
    this.#waiter = waiter.resolve
    return waiter.promise
  }

  // Ends this sink only; the shared drain keeps running for the others.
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

// The hub delivers each frame to a DID once, so one device drain feeds every subscriber's sink.
export class ReceiveFanout {
  #sinks = new Set<ReceiveSink>()

  /** Add a sink and hand back its subscription; `ack` is shared by every sink. */
  open(
    options: DeviceHubReceiveOptions,
    ack: (sequenceID: string) => void,
  ): HubReceiveSubscription {
    const sink = new ReceiveSink(options)
    this.#sinks.add(sink)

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
      ack,
    }
  }

  // A frame no sink acks is redelivered by the hub on reconnect.
  push(message: StoredMessage): void {
    for (const sink of this.#sinks) {
      sink.push(message)
    }
  }

  close(): void {
    for (const sink of this.#sinks) {
      sink.stop()
    }
    this.#sinks.clear()
  }
}
