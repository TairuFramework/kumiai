import { onAbort } from '@sozai/async'

export const OPENING_REPEAT_MS = 2000
export const ANSWER_TIMEOUT_MS = 10_000
export const OPENING_TIMEOUT_MS = 30_000
export const CONFIRM_TIMEOUT_MS = 10_000
export const CONFIRM_REPEAT_MS = 2000
export const CONFIRM_REPLY_MS = 1000
export const WAITING_ANSWERS = 8
export const OUTGOING_ATTEMPTS = 8

export const INCOMING_CHECKS = 16
export const SENDER_CHECKS = 4
export const OPENINGS_PER_SECOND = 5
export const REPEATS_PER_SECOND = 5
export const RATE_WINDOW_MS = 1000
export const ANSWER_REPEAT_MS = 1000
export const REMEMBERED_OPENINGS = 256
export const REFUSAL_LIFETIME_MS = 30_000
export const ACCEPT_TIMEOUT_MS = 5000
export const MEMBER_ACCEPT_CALLS = 4
export const DEVICE_ACCEPT_CALLS = 64
export const MEMBER_SESSIONS = 4

export const WAITING_FRAMES = 64
export const WAITING_FRAME_BYTES = 1024 * 1024
export const GAP_TIMEOUT_MS = 10_000
export const UNREAD_MESSAGES = 1024
export const UNREAD_BYTES = 4 * 1024 * 1024
export const PUBLISH_BACKOFF = { initialMs: 250, maxMs: 5000 }
export const DEFAULT_IDLE_TIMEOUT_MS = 30_000
export const MIN_IDLE_TIMEOUT_MS = 1000
export const MAX_IDLE_TIMEOUT_MS = 86_400_000
export const SESSION_LIFETIME_MS = 86_400_000
export const CLOCK_CHECK_MS = 60_000
export const CLEAN_END_TIMEOUT_MS = 5000
export const ERROR_END_TIMEOUT_MS = 2000
export const PEER_CHECK_MS = 60_000

export const INCOMING_BACKOFF = { initialMs: 250, maxMs: 30_000 }
export const RETRY_PAUSE_MS = 250
export const SHUTDOWN_TIMEOUT_MS = 2000
export const SHUTDOWN_WARNING_MS = 5000
export const UNREAD_TIMEOUT_MS = 5000
export const MAX_PROTOCOL_BYTES = 256

export type ReleaseSlot = () => void

export type TunnelSlots = {
  tryTake(): ReleaseSlot | null
  take(signal: AbortSignal): Promise<ReleaseSlot>
}

export function createTunnelSlots(limit: number): TunnelSlots {
  let used = 0
  const waiting: Array<() => void> = []
  const claim = (): ReleaseSlot => {
    used++
    let held = true
    return () => {
      if (!held) return
      held = false
      used--
      waiting.shift()?.()
    }
  }
  return {
    tryTake: () => (used < limit ? claim() : null),
    take: async (signal) => {
      signal.throwIfAborted()
      if (used < limit) return claim()
      return await new Promise((resolve, reject) => {
        const serve = () => {
          stop()
          resolve(claim())
        }
        const stop = onAbort(signal, () => {
          waiting.splice(waiting.indexOf(serve), 1)
          reject(signal.reason)
        })
        waiting.push(serve)
      })
    },
  }
}

export type KeyedTunnelSlots = { tryTake(key: string): ReleaseSlot | null; size(): number }

export function createKeyedTunnelSlots(limit: number): KeyedTunnelSlots {
  const used = new Map<string, number>()
  return {
    size: () => used.size,
    tryTake: (key) => {
      const count = used.get(key) ?? 0
      if (count >= limit) return null
      used.set(key, count + 1)
      let held = true
      return () => {
        if (!held) return
        held = false
        const left = (used.get(key) ?? 1) - 1
        if (left > 0) used.set(key, left)
        else used.delete(key)
      }
    },
  }
}

export type DeviceTunnelSlots = {
  incoming: TunnelSlots
  outgoing: TunnelSlots
  senders: KeyedTunnelSlots
  accepts: TunnelSlots
}

export function createDeviceTunnelSlots(): DeviceTunnelSlots {
  return {
    incoming: createTunnelSlots(INCOMING_CHECKS),
    outgoing: createTunnelSlots(OUTGOING_ATTEMPTS),
    senders: createKeyedTunnelSlots(SENDER_CHECKS),
    accepts: createTunnelSlots(DEVICE_ACCEPT_CALLS),
  }
}

export type TunnelRate = { allows(key: string): boolean; prune(): void; size(): number }
export type TunnelRateParams = { limit: number; windowMs: number; now(): number }

export function createTunnelRate({ limit, windowMs, now }: TunnelRateParams): TunnelRate {
  const times = new Map<string, Array<number>>()
  const recent = (key: string, at: number) =>
    (times.get(key) ?? []).filter((time) => at - time < windowMs)
  return {
    size: () => times.size,
    allows: (key) => {
      const at = now()
      const used = recent(key, at)
      const allowed = used.length < limit
      if (allowed) used.push(at)
      times.set(key, used)
      return allowed
    },
    prune: () => {
      const at = now()
      for (const key of [...times.keys()]) if (recent(key, at).length === 0) times.delete(key)
    },
  }
}
