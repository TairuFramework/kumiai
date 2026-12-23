import { type Deferred, defer, getBackoffDelay } from '@sozai/async'

import { PUBLISH_BACKOFF } from './tunnel-limits.js'
import { isFinalHubError } from './tunnel-topic.js'

type Outgoing = {
  taken: Deferred<void>
  retry: boolean
  message: boolean
  plaintext?: Uint8Array
  frame?: Uint8Array
}
export type SendFrameParams = { plaintext: Uint8Array; message?: boolean; first?: boolean }
export type TunnelSenderParams = {
  seal(plaintext: Uint8Array): Uint8Array
  publish(frame: Uint8Array): Promise<unknown>
  sending(message: boolean): void
  failed(error: unknown): void
}
export type TunnelSender = {
  start(): void
  send(params: SendFrameParams): Promise<Uint8Array>
  repeat(frame: Uint8Array): void
  retryNow(): void
  isIdle(): boolean
  clear(error: unknown): void
  stop(): void
}

export function createTunnelSender(params: TunnelSenderParams): TunnelSender {
  const queue: Array<Outgoing> = []
  let current: Outgoing | undefined
  let started = false
  let stopped = false
  let wake: (() => void) | undefined

  const pause = async (delay: number) => {
    let timer: ReturnType<typeof setTimeout> | undefined
    await new Promise<void>((resolve) => {
      timer = setTimeout(resolve, delay)
      wake = resolve
    })
    wake = undefined
    clearTimeout(timer)
  }
  const deliver = async (outgoing: Outgoing, frame: Uint8Array) => {
    for (let attempt = 1; !stopped; attempt++) {
      try {
        await params.publish(frame)
        outgoing.taken.resolve()
        return
      } catch (error) {
        if (stopped) return
        if (isFinalHubError(error)) {
          params.failed(error)
          return
        }
        if (!outgoing.retry) return
        await pause(getBackoffDelay(PUBLISH_BACKOFF, attempt))
      }
    }
  }
  const run = async () => {
    if (!started || current != null) return
    while (!stopped) {
      current = queue.shift()
      if (current == null) return
      try {
        if (current.plaintext != null) current.frame = params.seal(current.plaintext)
      } catch (error) {
        params.failed(error)
        current.taken.reject(error)
        continue
      }
      if (current.frame == null) continue
      params.sending(current.message)
      await deliver(current, current.frame)
    }
  }
  const add = (outgoing: Outgoing, first = false) => {
    if (first) queue.unshift(outgoing)
    else queue.push(outgoing)
    void run()
  }
  return {
    start: () => {
      started = true
      void run()
    },
    send: async ({ plaintext, message = false, first }) => {
      const outgoing: Outgoing = { taken: defer<void>(), retry: true, message, plaintext }
      add(outgoing, first)
      await outgoing.taken.promise
      return outgoing.frame ?? plaintext
    },
    repeat: (frame) => {
      const taken = defer<void>()
      void taken.promise.catch(() => {})
      add({ taken, retry: false, message: false, frame })
    },
    retryNow: () => wake?.(),
    isIdle: () => current == null && queue.length === 0,
    clear: (error) => {
      current?.taken.reject(error)
      for (const outgoing of queue.splice(0)) outgoing.taken.reject(error)
    },
    stop: () => {
      stopped = true
      wake?.()
    },
  }
}
