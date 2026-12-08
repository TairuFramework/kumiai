import type { StoredMessage } from '@kumiai/hub-protocol'

import type { GroupUnwrapResult } from './crypto.js'
import type { HubMux } from './hub-mux.js'

export class DeliveryHold {
  #depth = 0
  #waiting = new Set<() => void>()

  get holding(): boolean {
    return this.#depth > 0
  }

  hold(): void {
    this.#depth++
  }

  release(): void {
    if (this.#depth === 0) return
    this.#depth--
    if (this.#depth > 0) return
    const waiting = [...this.#waiting]
    this.#waiting.clear()
    for (const flush of waiting) flush()
  }

  defer(flush: () => void): void {
    this.#waiting.add(flush)
  }
}

export type OpenOncePathParams<Opened> = {
  mux: HubMux
  topicID: string
  unwrap: (bytes: Uint8Array) => GroupUnwrapResult | Promise<GroupUnwrapResult>
  project: (message: StoredMessage, opened: GroupUnwrapResult) => Opened | undefined
  note?: (message: StoredMessage, failure: unknown) => void
  wakeup?: (message: StoredMessage) => boolean | Promise<boolean>
  ingress?: (task: () => Promise<void>) => Promise<void>
  retainOnFailure?: (message: StoredMessage, error: unknown) => boolean
  hold?: DeliveryHold
}

type HeldFrame<Opened> = {
  message: StoredMessage
  value: Opened
  ack: () => void
}

export function createOpenOncePath<Opened>(
  params: OpenOncePathParams<Opened>,
): (onOpened: (value: Opened) => void) => () => void {
  const { mux, topicID, unwrap, project, note, wakeup, retainOnFailure, hold } = params
  const listeners = new Set<(value: Opened) => void>()
  const held: Array<HeldFrame<Opened>> = []
  let unsubscribe: (() => void) | undefined
  let opening: Promise<void> = Promise.resolve()
  const ingress =
    params.ingress ??
    ((task: () => Promise<void>) => {
      const op = opening.then(task)
      opening = op.catch(() => {})
      return op
    })
  const flush = (): void => {
    for (const { message, value, ack } of held.splice(0)) {
      note?.(message, undefined)
      try {
        for (const listener of [...listeners]) listener(value)
      } catch {}
      ack()
    }
  }
  return (onOpened: (value: Opened) => void): (() => void) => {
    listeners.add(onOpened)
    unsubscribe ??= mux.onInbound({
      topicID,
      listener: (message, ack) => {
        let handled = true
        void ingress(async () => {
          if (await wakeup?.(message)) return
          let opened: GroupUnwrapResult
          try {
            opened = await unwrap(message.payload)
          } catch (error) {
            note?.(message, error)
            throw error
          }
          const value = project(message, opened)
          if (value === undefined) {
            note?.(message, undefined)
            return
          }
          if (hold?.holding === true) {
            handled = false
            held.push({ message, value, ack })
            hold.defer(flush)
            return
          }
          note?.(message, undefined)
          for (const listener of [...listeners]) listener(value)
        })
          .catch((error: unknown) => {
            if (retainOnFailure?.(message, error) === true) handled = false
          })
          .finally(() => {
            if (handled) ack()
          })
      },
    })
    return () => {
      listeners.delete(onOpened)
      if (listeners.size === 0) {
        unsubscribe?.()
        unsubscribe = undefined
      }
    }
  }
}
