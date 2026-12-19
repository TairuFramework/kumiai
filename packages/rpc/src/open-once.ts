import { MAX_PAYLOAD_LENGTH, type StoredMessage } from '@kumiai/hub-protocol'

import { type GroupUnwrapResult, isFrameAhead } from './crypto.js'
import type { HubMux } from './hub-mux.js'

export class DeliveryHold {
  #waiting = new Set<() => void>()
  #isDisposed: () => boolean
  #depth = 0
  #bytes = 0
  #count = 0
  #generation = 0

  constructor(isDisposed = () => false) {
    this.#isDisposed = isDisposed
  }

  get disposed(): boolean {
    return this.#isDisposed()
  }

  get generation(): number {
    return this.#generation
  }

  reserve(bytes: number): boolean {
    // Share one receive window of slots and one maximum raw hub payload across paths.
    if (this.#count >= 256 || this.#bytes + bytes > (MAX_PAYLOAD_LENGTH * 3) / 4) return false
    this.#count++
    this.#bytes += bytes
    return true
  }

  free(bytes: number): void {
    this.#count--
    this.#bytes -= bytes
  }

  cancel(flush: () => void): void {
    this.#waiting.delete(flush)
  }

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
    this.#generation++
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
  value?: Opened
  ack: () => void
}

export function createOpenOncePath<Opened>(
  params: OpenOncePathParams<Opened>,
): (onOpened: (value: Opened) => void) => () => void {
  const { mux, topicID, unwrap, project, note, wakeup, retainOnFailure, hold } = params
  const listeners = new Set<(value: Opened) => void>()
  const held = new Map<string, HeldFrame<Opened>>()
  let unsubscribe: (() => void) | undefined
  let opening: Promise<void> = Promise.resolve()
  const ingress =
    params.ingress ??
    ((task: () => Promise<void>) => {
      const op = opening.then(task)
      opening = op.catch(() => {})
      return op
    })
  const remove = (frame: HeldFrame<Opened>): void => {
    if (held.delete(frame.message.sequenceID) && frame.value === undefined) {
      hold?.free(frame.message.payload.byteLength)
    }
  }
  const clear = (): void => {
    for (const frame of held.values()) remove(frame)
    hold?.cancel(flush)
  }
  const deliver = (frame: HeldFrame<Opened>): void => {
    const { message, value, ack } = frame
    remove(frame)
    if (value !== undefined) {
      note?.(message, undefined)
      try {
        for (const listener of [...listeners]) listener(value)
      } catch {}
    }
    ack()
  }
  const retainAhead = (frame: HeldFrame<Opened>): boolean => {
    if (hold == null || hold.disposed || (!hold.holding && listeners.size === 0)) return false
    const { sequenceID, payload } = frame.message
    if (!held.has(sequenceID)) {
      if (!hold.reserve(payload.byteLength)) return false
      held.set(sequenceID, frame)
    }
    hold.defer(flush)
    return true
  }
  const open = async (frame: HeldFrame<Opened>): Promise<void> => {
    const { message } = frame
    const generation = hold?.generation
    let opened: GroupUnwrapResult
    try {
      opened = await unwrap(message.payload)
    } catch (error) {
      note?.(message, error)
      if (retainOnFailure?.(message, error)) {
        if (message.logPosition == null && isFrameAhead(error) && retainAhead(frame)) {
          if (generation !== hold?.generation && !hold?.holding) enqueue(frame, true)
        }
        return
      }
      if (!hold?.disposed && listeners.size > 0) deliver(frame)
      return
    }
    if (hold?.disposed || (!hold?.holding && listeners.size === 0)) return
    const value = project(message, opened)
    if (value === undefined) {
      note?.(message, undefined)
      deliver(frame)
      return
    }
    if (held.has(message.sequenceID)) hold?.free(message.payload.byteLength)
    frame.value = value
    if (hold?.holding) {
      // Opening spends the message key, so these values cannot be recovered by redelivery.
      held.set(message.sequenceID, frame)
      hold.defer(flush)
    } else {
      deliver(frame)
    }
  }
  const enqueue = (frame: HeldFrame<Opened>, retry: boolean): void => {
    const { message } = frame
    void ingress(async () => {
      if (hold?.disposed) return
      const existing = held.get(message.sequenceID)
      if (retry) {
        if (existing !== frame) return
        if (frame.value !== undefined) {
          if (hold?.holding) hold.defer(flush)
          else deliver(frame)
          return
        }
      } else if (existing != null) {
        existing.ack = frame.ack
        return
      } else if (await wakeup?.(message)) {
        if (!hold?.disposed) frame.ack()
        return
      }
      await open(frame)
    }).catch((error: unknown) => {
      if (!retainOnFailure?.(message, error) && listeners.size > 0) {
        remove(frame)
        frame.ack()
      }
    })
  }
  function flush(): void {
    // Queue later values behind this release's retries, even if a retry stays ahead.
    let queued = false
    for (const frame of held.values()) {
      if (hold?.disposed || listeners.size === 0) {
        clear()
        return
      }
      if (hold?.holding) {
        hold.defer(flush)
        return
      }
      if (frame.value === undefined) queued = true
      if (queued) enqueue(frame, true)
      else deliver(frame)
    }
  }
  return (onOpened: (value: Opened) => void): (() => void) => {
    listeners.add(onOpened)
    unsubscribe ??= mux.onInbound({
      topicID,
      listener: (message, ack) => {
        const existing = held.get(message.sequenceID)
        if (existing != null) {
          existing.ack = ack
          return
        }
        enqueue({ message, ack }, false)
      },
    })
    return () => {
      listeners.delete(onOpened)
      if (listeners.size === 0) {
        unsubscribe?.()
        unsubscribe = undefined
        if (!hold?.holding) clear()
      }
    }
  }
}
