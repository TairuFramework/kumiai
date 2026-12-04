import type { Logger } from '@sozai/log'

import { AckBatch } from './ack-backoff.js'

const MAX_UNSENT_ACKS = 4096
const DISPOSE_ACK_FLUSH_TIMEOUT_MS = 1000

export type AckLedgerParams = {
  flushMs: number
  flushMax: number
  signal: AbortSignal
  logger?: Logger
}

export class AckLedger {
  #flushMs: number
  #flushMax: number
  #signal: AbortSignal
  #logger?: Logger
  #ackBatch: AckBatch | null = null
  #ackedPending = new Set<string>()
  #unsentAcks = new Set<string>()

  constructor(params: AckLedgerParams) {
    this.#flushMs = params.flushMs
    this.#flushMax = params.flushMax
    this.#signal = params.signal
    this.#logger = params.logger
  }

  connect(send: (ids: Array<string>) => Promise<void>): void {
    this.#ackedPending.clear()
    const ackBatch = new AckBatch({
      flushMs: this.#flushMs,
      flushMax: this.#flushMax,
      send: async (ids) => {
        try {
          await send(ids)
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

  detach(): void {
    this.#keepUnsentAcks(this.#ackBatch?.take() ?? [])
    this.#ackBatch?.dispose()
    this.#ackBatch = null
  }

  ack(sequenceID: string): void {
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
