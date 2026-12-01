import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription } from '@kumiai/hub-tunnel'

import type { DeviceHubReceiveOptions } from './hub-like-types.js'

type DoneResult = IteratorResult<StoredMessage>

/**
 * One independent receive subscriber. The underlying single hub/receive drain
 * fans every decoded message to every active sink; each sink buffers in its own
 * queue and parks a single waiter when drained. Sinks are long-lived across
 * reconnects — only the draining channel is swapped, never the sinks.
 *
 * A sink filters by sender and by topic, and both have to happen here rather
 * than in a wrapper around the iterator. A sink parks exactly one waiter, so a
 * layer that filters by calling `next()` on its behalf takes that slot from the
 * consumer — which is why an iterator-wrapping view starves a directed session
 * even when it drops nothing.
 *
 * A subscriber that asks for neither still gets everything: the group-peer mux
 * calls `receive(localDID)` unscoped and demuxes topics itself, after the frames
 * it holds have been decrypted for it. A directed tunnel cannot, which is what
 * both filters exist for.
 */
class ReceiveSink {
  #queue: Array<StoredMessage> = []
  #waiter: ((result: DoneResult) => void) | null = null
  #stopped = false
  #senderDID: string | undefined
  #topicID: string | undefined

  constructor(options?: DeviceHubReceiveOptions) {
    // Canonicalize the scope so a peer:4 sender attested by its long form (an
    // embed-long-form hub client) still matches its short-form route DID.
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
    return new Promise<DoneResult>((resolve) => {
      this.#waiter = resolve
    })
  }

  // Ends this sink only. Resolves a parked waiter as done and drops any buffer;
  // the shared drain + connection keep running for the remaining sinks.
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

// Fan-out receive: one underlying hub/receive drain feeds N independent
// subscriber sinks (group-peer muxes + sync transports share one device DID
// drain). Each sink owns its queue + waiter; sinks survive reconnects, only
// the draining channel is replaced.
export class ReceiveFanout {
  #sinks = new Set<ReceiveSink>()

  /** Add a sink and hand back its subscription; `ack` is shared by every sink. */
  open(
    options: DeviceHubReceiveOptions,
    ack: (sequenceID: string) => void,
  ): HubReceiveSubscription {
    const sink = new ReceiveSink(options)
    this.#sinks.add(sink)

    // Removing one sink ends only that subscription; the shared drain,
    // connection and AckBatch persist while any other sink remains. Full
    // teardown happens only via the adapter's dispose().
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

  // Fan the decoded message out to every active sink. Sinks whose mux has no
  // listener for the topic simply never pull/ack it; that is expected and the
  // hub redelivers such messages on reconnect.
  push(message: StoredMessage): void {
    for (const sink of this.#sinks) {
      sink.push(message)
    }
  }

  // End every subscription: stop each sink (resolving parked waiters as done)
  // and drop them.
  close(): void {
    for (const sink of this.#sinks) {
      sink.stop()
    }
    this.#sinks.clear()
  }
}
