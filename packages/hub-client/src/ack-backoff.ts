import type { Logger } from '@sozai/log'
import type { GetRandomValues } from '@sozai/runtime'

export type ComputeBackoffParams = {
  attempt: number
  base: number
  max: number
  jitter: number
  getRandomValues: GetRandomValues
}

// Ack batching and reconnect-backoff utilities for the single-connection
// `HubLike` adapter. These are intentionally duplicated from the older
// per-group transport stack (`group-channel.ts`): that stack is removed in a
// later phase, so the new adapter owns its own copy rather than importing
// across a module that is about to disappear.

// --- Ack batching ---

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
   * Send pending ids and await sends already in flight, so disposal cannot
   * abort an earlier timer- or size-triggered send. Never rejects: send errors
   * are logged, and the sender owns retaining failed ids for retry.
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

// --- Backoff ---

export function computeBackoff({
  attempt,
  base,
  max,
  jitter,
  getRandomValues,
}: ComputeBackoffParams): number {
  const exponential = base * 2 ** attempt
  const jittered =
    exponential *
    (1 + jitter * ((2 * (getRandomValues(new Uint32Array(1))[0] ?? 0)) / 0x1_0000_0000 - 1))
  const clamped = Math.min(jittered, max)
  return Math.max(clamped, 0)
}

export function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('aborted'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      reject(signal.reason ?? new Error('aborted'))
    }
    signal.addEventListener('abort', onAbort)
  })
}
