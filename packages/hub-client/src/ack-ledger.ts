import type { Logger } from '@sozai/log'

import { AckBatch } from './ack-backoff.js'

// Unsent acks kept for the next connection; past this the hub's redelivery is the fallback.
const MAX_UNSENT_ACKS = 4096
// How long a dispose waits for its last ack batch before aborting the client.
const DISPOSE_ACK_FLUSH_TIMEOUT_MS = 1000

export type AckLedgerParams = {
  flushMs: number
  flushMax: number
  /** The adapter's signal: once aborted, every send on its channel fails. */
  signal: AbortSignal
  logger?: Logger
}

/**
 * The device's acks across connections: one batch per receive channel, deduped
 * across sinks, with unsent acks carried to the next connection.
 */
export class AckLedger {
  #flushMs: number
  #flushMax: number
  #signal: AbortSignal
  #logger?: Logger
  #ackBatch: AckBatch | null = null
  // Ack dedupe: ack the hub at most once per sequenceID across all sinks. Holds
  // sequenceIDs fed to the current AckBatch but not yet flushed; pruned when the
  // batch flushes (see the send wrapper in #openInner) and cleared whenever the
  // AckBatch is reset on reconnect/dispose so redelivered messages can re-ack.
  // Bounded by the in-flight (unflushed) ack count.
  #ackedPending = new Set<string>()
  // Acks the hub never received: pending when a connection ended, or in a send that failed. A frame
  // left unacked is redelivered, and MLS cannot open a frame twice, so they go out first on the
  // next connection. Oldest dropped past the bound.
  #unsentAcks = new Set<string>()

  constructor(params: AckLedgerParams) {
    this.#flushMs = params.flushMs
    this.#flushMax = params.flushMax
    this.#signal = params.signal
    this.#logger = params.logger
  }

  /** Start a batch for a new receive channel, sending the acks carried over first. */
  connect(send: (ids: Array<string>) => Promise<void>): void {
    // A fresh AckBatch means the prior batch's pending acks (if any) were
    // dropped without flushing; clear the dedupe set so the hub's redelivered
    // messages can be acked again on this connection.
    this.#ackedPending.clear()
    const ackBatch = new AckBatch({
      flushMs: this.#flushMs,
      flushMax: this.#flushMax,
      send: async (ids) => {
        try {
          await send(ids)
          // A successful retry must not survive in the carry-over set.
          for (const id of ids) {
            this.#unsentAcks.delete(id)
          }
        } catch (error) {
          this.#keepUnsentAcks(ids)
          throw error
        } finally {
          // Forget flushed sequenceIDs so the dedupe set stays bounded; a future
          // redelivery (after reconnect) is then free to ack again.
          for (const id of ids) {
            this.#ackedPending.delete(id)
          }
        }
      },
      logger: this.#logger,
    })
    this.#ackBatch = ackBatch
    if (this.#unsentAcks.size > 0) {
      const carried = [...this.#unsentAcks]
      this.#unsentAcks.clear()
      for (const id of carried) {
        this.#ackedPending.add(id)
        ackBatch.add(id)
      }
      void ackBatch.flush()
    }
  }

  /** Drop the current batch, keeping its unsent acks for the next connection. */
  detach(): void {
    this.#keepUnsentAcks(this.#ackBatch?.take() ?? [])
    this.#ackBatch?.dispose()
    this.#ackBatch = null
  }

  ack(sequenceID: string): void {
    // Dedupe across all sinks: the first ack for a sequenceID feeds the
    // shared AckBatch; repeats (same or another sink) are no-ops until the
    // batch flushes and prunes it. If no batch is live (mid-reconnect), skip
    // recording so a post-reconnect re-ack still reaches the hub.
    if (this.#ackedPending.has(sequenceID)) {
      return
    }
    const ackBatch = this.#ackBatch
    if (ackBatch == null) {
      this.#keepUnsentAcks([sequenceID])
      return
    }
    this.#ackedPending.add(sequenceID)
    ackBatch.add(sequenceID)
  }

  /**
   * Detach the batch and flush it, or null when there is none. Not async, so a
   * dispose with no batch takes no extra turn before its abort.
   */
  drainForDispose(): Promise<void> | null {
    const ackBatch = this.#ackBatch
    this.#ackBatch = null
    if (ackBatch == null) {
      return null
    }
    return this.#drain(ackBatch)
  }

  async #drain(ackBatch: AckBatch): Promise<void> {
    const flushAcks = async (): Promise<void> => {
      const queueUnsent = (): void => {
        const carried = [...this.#unsentAcks]
        this.#unsentAcks.clear()
        for (const id of carried) {
          this.#ackedPending.add(id)
          ackBatch.add(id)
        }
      }
      queueUnsent()
      await ackBatch.flush()
      // A send already in flight may have failed during the drain. Retry it
      // once without spinning on a dead connection or extending the timeout.
      if (!this.#signal.aborted && this.#unsentAcks.size > 0) {
        queueUnsent()
        await ackBatch.flush()
      }
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        flushAcks(),
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, DISPOSE_ACK_FLUSH_TIMEOUT_MS)
        }),
      ])
    } catch (error) {
      this.#logger?.debug('hub-like ack flush during dispose failed', { error })
    } finally {
      clearTimeout(timer)
    }
    ackBatch.dispose()
  }

  /** Acks fed to a batch or kept for later that the hub has not confirmed. */
  unacknowledgedCount(): number {
    return new Set([...this.#ackedPending, ...this.#unsentAcks]).size
  }

  clear(): void {
    this.#ackedPending.clear()
  }

  #keepUnsentAcks(ids: Array<string>): void {
    for (const id of ids) {
      this.#unsentAcks.add(id)
      if (this.#unsentAcks.size > MAX_UNSENT_ACKS) {
        this.#unsentAcks.delete(this.#unsentAcks.values().next().value as string)
      }
    }
  }
}
