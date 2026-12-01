import type { Logger } from '@sozai/log'

import { AckBatch } from './ack-backoff.js'

// Past this the hub's redelivery is the fallback.
const MAX_UNSENT_ACKS = 4096
const DISPOSE_ACK_FLUSH_TIMEOUT_MS = 1000

export type AckLedgerParams = {
  flushMs: number
  flushMax: number
  /** The adapter's signal: once aborted, every send on its channel fails. */
  signal: AbortSignal
  logger?: Logger
}

/** Acks across connections: one batch per channel, deduped across sinks, unsent ones carried. */
export class AckLedger {
  #flushMs: number
  #flushMax: number
  #signal: AbortSignal
  #logger?: Logger
  #ackBatch: AckBatch | null = null
  // Fed to the current batch, not yet flushed. Cleared with each new batch so redeliveries re-ack.
  #ackedPending = new Set<string>()
  // Acks the hub never received. MLS cannot open a redelivered frame twice, so these go out first
  // on the next connection.
  #unsentAcks = new Set<string>()

  constructor(params: AckLedgerParams) {
    this.#flushMs = params.flushMs
    this.#flushMax = params.flushMax
    this.#signal = params.signal
    this.#logger = params.logger
  }

  /** Start a batch for a new channel, sending carried acks first. */
  connect(send: (ids: Array<string>) => Promise<void>): void {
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

  /** Drop the current batch, carrying its unsent acks. */
  detach(): void {
    this.#keepUnsentAcks(this.#ackBatch?.take() ?? [])
    this.#ackBatch?.dispose()
    this.#ackBatch = null
  }

  ack(sequenceID: string): void {
    // No live batch (mid-reconnect): carry it, so the re-ack still reaches the hub.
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

  /** Not async: a dispose with no batch must take no extra turn before its abort. */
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
      // Retry once a send that failed during the drain; never spin on a dead connection.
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
