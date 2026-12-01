import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, MailboxHub } from '@kumiai/hub-tunnel'
import { BackpressureError, decodeEnvelope } from '@kumiai/hub-tunnel'
import { fromB64 } from '@sozai/codec'
import type { Logger } from '@sozai/log'
import type { Now } from '@sozai/runtime'

import type { PeerScopedHubViewParams } from './peer-scoped-hub-view.js'
import { createPeerScopedHubView } from './peer-scoped-hub-view.js'

type BufferedFrame = { message: StoredMessage; expiresAt?: number }
// Retired readers retain their own resolver, never a successor's wakeup slot.
type Reader = {
  closed: boolean
  reading: boolean
  wake?: () => void
}

type Drain = {
  inner: HubReceiveSubscription
  queue: Array<BufferedFrame>
  queuedIDs: Set<string>
  timer?: ReturnType<typeof setTimeout>
  reader?: Reader
  done: boolean
  error?: unknown
}

function wakeReader(drain: Drain): void {
  const reader = drain.reader
  if (reader != null && !reader.closed) reader.wake?.()
}

function closeReader({ drain, reader }: { drain: Drain; reader: Reader }): void {
  if (reader.closed) return
  reader.closed = true
  // Delayed cleanup can run after a successor acquires this drain.
  if (drain.reader === reader) drain.reader = undefined
  const wake = reader.wake
  reader.wake = undefined
  wake?.()
}

export class BufferedPeerHubViewError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'BufferedPeerHubViewError'
  }
}

export type BufferedPeerHubView = MailboxHub & { dispose: () => void }

/**
 * Epoch view of the one group this buffer serves: `currentEpoch` and `onEpochChanged` must refer to
 * the same group as the view's `groupID`. The adapter filters epoch events to that group.
 */
export type BufferedEpochInspection = {
  /** Epoch a frame's ciphertext claims, or `undefined` when it carries none. */
  inspectEpoch(ciphertext: Uint8Array): bigint | undefined
  /** The group's local epoch, or `null` when the group is not held. */
  currentEpoch(): number | null
  /**
   * Called after this group's local epoch changes, only once `currentEpoch()` already returns the
   * new epoch: held frames are re-checked inside the listener. Returns the unsubscribe.
   */
  onEpochChanged(listener: () => void): () => void
}

export type BufferedPeerHubViewParams = PeerScopedHubViewParams & {
  monotonicNow: Now
  epochs: BufferedEpochInspection
  groupID: string
  reconnectTimeoutMs?: number
  logger?: Logger
}

/** Retain the peer's receive sink through session teardown before decrypting buffered frames. */
export function createBufferedPeerHubView(params: BufferedPeerHubViewParams): BufferedPeerHubView {
  const { isAcknowledged, ...hub } = createPeerScopedHubView(params)
  const drains = new Map<string, Drain>()
  let disposed = false
  const ready = (message: StoredMessage): boolean => {
    try {
      const epoch = params.epochs.inspectEpoch(fromB64(decodeEnvelope(message.payload).ciphertext))
      const localEpoch = params.epochs.currentEpoch()
      // New-epoch frames can reach a listener or dialer before its commit. Hold until teardown or expiry.
      // Listener replacement and dialer cancellation retire old sessions. MLS admission stays unchanged.
      return epoch == null || localEpoch == null || epoch <= BigInt(localEpoch)
    } catch {
      return true
    }
  }
  const logDrop = (message: StoredMessage, reason: string) => {
    params.logger?.warn('hub tunnel buffer frame dropped', {
      groupID: params.groupID,
      peerDID: params.peerDID,
      sequenceID: message.sequenceID,
      reason,
    })
  }
  const dropHeld = (drain: Drain, message: StoredMessage, reason: string) => {
    logDrop(message, reason)
    drain.queuedIDs.delete(message.sequenceID)
    try {
      void Promise.resolve(drain.inner.ack?.(message.sequenceID)).catch((error) => {
        params.logger?.warn('hub tunnel buffer acknowledgement failed', {
          error,
          sequenceID: message.sequenceID,
        })
      })
    } catch (error) {
      params.logger?.warn('hub tunnel buffer acknowledgement failed', {
        error,
        sequenceID: message.sequenceID,
      })
    }
  }
  const expire = (drain: Drain) => {
    if (drain.timer != null) clearTimeout(drain.timer)
    drain.timer = undefined
    const now = params.monotonicNow()
    drain.queue = drain.queue.filter((frame) => {
      if (frame.expiresAt == null || ready(frame.message)) {
        frame.expiresAt = undefined
        return true
      }
      if (frame.expiresAt != null && frame.expiresAt <= now) {
        dropHeld(drain, frame.message, 'future-epoch-timeout')
        return false
      }
      return true
    })
    const next = Math.min(
      ...drain.queue.flatMap((frame) => (frame.expiresAt == null ? [] : [frame.expiresAt])),
    )
    if (Number.isFinite(next) && !disposed) {
      drain.timer = setTimeout(
        () => {
          expire(drain)
          wakeReader(drain)
        },
        Math.max(0, next - now),
      )
      ;(drain.timer as unknown as { unref?: () => void }).unref?.()
    }
  }
  const unwatchEpoch = params.epochs.onEpochChanged(() => {
    for (const drain of drains.values()) {
      expire(drain)
      wakeReader(drain)
    }
  })
  return {
    ...hub,
    receive: ({ subscriberDID: did, ...options }) => {
      if (disposed) throw new BufferedPeerHubViewError('Hub tunnel buffer is disposed')
      const key = `${did}/${options?.topicID ?? ''}`
      let drain = drains.get(key)
      // Each drain has one transport reader. A successor acquires it only after teardown returns it.
      if (drain?.reader != null)
        throw new BufferedPeerHubViewError('Hub tunnel buffer already has a reader')
      const carried: Array<BufferedFrame> = []
      if (drain?.done === true) {
        if (drain.timer != null) clearTimeout(drain.timer)
        for (const frame of drain.queue) {
          if (ready(frame.message)) carried.push({ message: frame.message })
          else dropHeld(drain, frame.message, 'drain-replaced')
        }
        drains.delete(key)
        drain = undefined
      }
      if (drain == null) {
        const inner = hub.receive({ subscriberDID: did, ...options })
        drain = {
          inner,
          queue: carried,
          queuedIDs: new Set(carried.map((frame) => frame.message.sequenceID)),
          done: false,
        }
        drains.set(key, drain)
        const current = drain
        void (async () => {
          try {
            for await (const message of inner) {
              if (current.done) break
              if (current.queuedIDs.has(message.sequenceID)) continue
              expire(current)
              const future = !ready(message)
              const held = current.queue.filter((frame) => frame.expiresAt != null).length
              if (future && held >= 16) {
                dropHeld(current, message, 'future-epoch-capacity')
                continue
              }
              if (!future && current.queue.length - held >= 256) {
                // Leave the overflow frame unacked: it is redelivered on the hub's next replay.
                logDrop(message, 'handoff-capacity')
                throw new BackpressureError('Hub tunnel responder handoff buffer overflow')
              }
              current.queuedIDs.add(message.sequenceID)
              current.queue.push({
                message,
                ...(future
                  ? { expiresAt: params.monotonicNow() + (params.reconnectTimeoutMs ?? 30_000) }
                  : {}),
              })
              expire(current)
              wakeReader(current)
            }
          } catch (error) {
            current.error = error
          } finally {
            current.done = true
            current.inner.return?.()
            wakeReader(current)
          }
        })()
      }
      const current = drain
      const reader: Reader = { closed: false, reading: false }
      current.reader = reader
      const ownsReader = () => current.reader === reader && !reader.closed
      const close = () => closeReader({ drain: current, reader })
      const iterator: AsyncIterator<StoredMessage> = {
        next: async () => {
          if (reader.reading)
            throw new BufferedPeerHubViewError('Hub tunnel buffer reader has a pending read')
          reader.reading = true
          try {
            while (ownsReader()) {
              const index = current.queue.findIndex(
                (frame) =>
                  isAcknowledged(frame.message.sequenceID) ||
                  frame.expiresAt == null ||
                  ready(frame.message),
              )
              if (!ownsReader()) break
              if (index !== -1) {
                const frame = current.queue.splice(index, 1)[0] as BufferedFrame
                current.queuedIDs.delete(frame.message.sequenceID)
                // A replay can queue while the original is still being handled.
                if (isAcknowledged(frame.message.sequenceID)) {
                  try {
                    void Promise.resolve(current.inner.ack?.(frame.message.sequenceID)).catch(
                      () => {},
                    )
                  } catch {
                    // Local acknowledgement already proves this replay was handled.
                  }
                  continue
                }
                return { value: frame.message, done: false }
              }
              if (current.done) {
                if (current.error != null) throw current.error
                break
              }
              let wake: (() => void) | undefined
              await new Promise<void>((resolve) => {
                wake = resolve
                if (ownsReader()) reader.wake = resolve
                else resolve()
              })
              if (ownsReader() && reader.wake === wake) reader.wake = undefined
            }
            close()
            return { value: undefined, done: true }
          } catch (error) {
            close()
            throw error
          } finally {
            reader.reading = false
          }
        },
        return: async () => {
          close()
          return { value: undefined, done: true }
        },
        throw: async (error) => {
          close()
          throw error
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        return: close,
        ...(current.inner.ack == null ? {} : { ack: (id: string) => current.inner.ack?.(id) }),
      }
    },
    dispose: () => {
      if (disposed) return
      disposed = true
      unwatchEpoch()
      for (const drain of drains.values()) {
        drain.done = true
        if (drain.timer != null) clearTimeout(drain.timer)
        drain.queue.length = 0
        drain.queuedIDs.clear()
        if (drain.reader != null) closeReader({ drain, reader: drain.reader })
        drain.inner.return?.()
      }
      drains.clear()
    },
  }
}
