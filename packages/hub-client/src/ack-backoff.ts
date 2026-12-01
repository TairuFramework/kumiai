import { getBackoffDelay } from '@sozai/async'
import type { Logger } from '@sozai/log'
import type { GetRandomValues } from '@sozai/runtime'

export type ComputeBackoffParams = {
  attempt: number
  base: number
  max: number
  jitter: number
  getRandomValues: GetRandomValues
}

export type AckBatchParams = {
  flushMs: number
  flushMax: number
  send: (ids: Array<string>) => Promise<void>
  logger?: Logger
}

export class AckBatch {
  #flushMs: number
  #flushMax: number
  #send: (ids: Array<string>) => Promise<void>
  #logger?: Logger
  #ids: Set<string> = new Set()
  #inFlight = new Set<Promise<void>>()
  #timer: ReturnType<typeof setTimeout> | null = null

  constructor(params: AckBatchParams) {
    this.#flushMs = params.flushMs
    this.#flushMax = params.flushMax
    this.#send = params.send
    this.#logger = params.logger
  }

  add(id: string): void {
    const wasEmpty = this.#ids.size === 0
    this.#ids.add(id)
    if (this.#ids.size >= this.#flushMax) {
      if (this.#timer !== null) {
        clearTimeout(this.#timer)
        this.#timer = null
      }
      void this.flush()
      return
    }
    if (wasEmpty && this.#timer === null) {
      this.#timer = setTimeout(() => {
        this.#timer = null
        void this.flush()
      }, this.#flushMs)
    }
  }

  /**
   * Send pending ids and await sends already in flight, so disposal cannot abort an earlier send.
   * Never rejects: errors are logged, and the sender keeps failed ids for retry.
   */
  async flush(): Promise<void> {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    if (this.#ids.size > 0) {
      const snapshot = Array.from(this.#ids)
      this.#ids.clear()
      const send = (async () => {
        try {
          await this.#send(snapshot)
        } catch (err) {
          this.#logger?.error('ack batch send failed', {
            error: err,
            count: snapshot.length,
          })
        }
      })()
      this.#inFlight.add(send)
      void send.then(() => {
        this.#inFlight.delete(send)
      })
    }
    await Promise.all(this.#inFlight)
  }

  /** Hand back the pending ids without sending them, for a connection that replaces this one. */
  take(): Array<string> {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    const ids = Array.from(this.#ids)
    this.#ids.clear()
    return ids
  }

  dispose(): void {
    if (this.#timer !== null) {
      clearTimeout(this.#timer)
      this.#timer = null
    }
    this.#ids.clear()
  }
}

/** `base * 2 ** attempt` (0-based `attempt`), scaled by ±`jitter`, then capped to [0, `max`]. */
export function computeBackoff({
  attempt,
  base,
  max,
  jitter,
  getRandomValues,
}: ComputeBackoffParams): number {
  return getBackoffDelay({ initialMs: base, maxMs: max, jitter: { ratio: jitter } }, attempt + 1, {
    random: () => (getRandomValues(new Uint32Array(1))[0] ?? 0) / 0x1_0000_0000,
  })
}
