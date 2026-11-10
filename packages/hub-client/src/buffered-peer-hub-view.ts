import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, MailboxHub } from '@kumiai/hub-tunnel'
import { BackpressureError, decodeEnvelope } from '@kumiai/hub-tunnel'
import { fromB64 } from '@sozai/codec'

import type { PeerScopedHubViewParams } from './peer-scoped-hub-view.js'
import { createPeerScopedHubView } from './peer-scoped-hub-view.js'

// The package's ES-only declarations must not require DOM or Node timer globals.
const timers = globalThis as unknown as {
  setTimeout(callback: () => void, delay: number): unknown
  clearTimeout(timer: unknown): void
}

export type BufferedEpochInspection = {
  inspectEpoch(ciphertext: Uint8Array): bigint | undefined
  currentEpoch(): number | null
  onEpochChanged(listener: () => void): () => void
}

type BufferedFrame = { message: StoredMessage; expiresAt?: number }
// Retired readers retain their own resolver, never a successor's shared wakeup slot.
type Reader = {
  closed: boolean
  reading: boolean
  wake?: () => void
}

type Drain = {
  inner: HubReceiveSubscription
  queue: Array<BufferedFrame>
  queuedIDs: Set<string>
  timer?: unknown
  reader?: Reader
  done: boolean
  error?: unknown
}

function wakeReader(drain: Drain): void {
  const reader = drain.reader
  if (reader != null && !reader.closed) reader.wake?.()
}

function closeReader(drain: Drain, reader: Reader): void {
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

type BufferedPeerHubViewParams = PeerScopedHubViewParams & {
  epochs: BufferedEpochInspection
  groupID: string
  reconnectTimeoutMs?: number
  logger?: { warn(message: string, context?: Record<string, unknown>): void }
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
    if (drain.timer != null) timers.clearTimeout(drain.timer)
    drain.timer = undefined
    const now = Date.now()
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
      drain.timer = timers.setTimeout(
        () => {
          expire(drain)
          wakeReader(drain)
        },
        Math.max(0, next - now),
      )
      ;(drain.timer as unknown as { unref?: () => void }).unref?.()
    }
  }
  const retention = new Map<string, number | undefined>()
  const subscribes = new Map<string, Promise<void>>()
  let generation = 0
  const clearRetention = () => {
    retention.clear()
    generation++
  }
  const unwatchHub = hub.events?.on('status', (event) => {
    if (event.type === 'reconnecting' || event.type === 'connected') clearRetention()
  })
  const unwatchEpoch = params.epochs.onEpochChanged(() => {
    for (const drain of drains.values()) {
      expire(drain)
      wakeReader(drain)
    }
  })
  return {
    ...hub,
    subscribe: (options) => {
      const topicID = options.topicID
      const previous = subscribes.get(topicID) ?? Promise.resolve()
      const current = previous.then(async () => {
        if (disposed) throw new BufferedPeerHubViewError('Hub tunnel buffer is disposed')
        if (retention.has(topicID) && retention.get(topicID) === options.retention) return
        const startedGeneration = generation
        try {
          await hub.subscribe(options)
          if (!disposed && startedGeneration === generation)
            retention.set(topicID, options.retention)
        } catch (error) {
          retention.delete(topicID)
          generation++
          throw error
        }
      })
      // A failed call releases the next caller without swallowing its own rejection.
      const settled = current.catch(() => {})
      subscribes.set(topicID, settled)
      void settled.then(() => {
        if (subscribes.get(topicID) === settled) subscribes.delete(topicID)
      })
      return current
    },
    receive: ({ subscriberDID: did, ...options }) => {
      if (disposed) throw new BufferedPeerHubViewError('Hub tunnel buffer is disposed')
      const key = `${did}/${options?.topicID ?? ''}`
      let drain = drains.get(key)
      // Each drain has one transport reader. A successor acquires it only after teardown returns it.
      if (drain?.reader != null)
        throw new BufferedPeerHubViewError('Hub tunnel buffer already has a reader')
      const carried: Array<BufferedFrame> = []
      if (drain?.done === true) {
        if (drain.timer != null) timers.clearTimeout(drain.timer)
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
                  ? { expiresAt: Date.now() + (params.reconnectTimeoutMs ?? 30_000) }
                  : {}),
              })
              expire(current)
              wakeReader(current)
            }
          } catch (error) {
            current.error = error
          } finally {
            if (!disposed) clearRetention()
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
      const close = () => closeReader(current, reader)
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
                // A replay can enter this queue while the original is still being handled.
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
      unwatchHub?.()
      clearRetention()
      for (const drain of drains.values()) {
        drain.done = true
        if (drain.timer != null) timers.clearTimeout(drain.timer)
        drain.queue.length = 0
        drain.queuedIDs.clear()
        if (drain.reader != null) closeReader(drain, drain.reader)
        drain.inner.return?.()
      }
      drains.clear()
    },
  }
}
