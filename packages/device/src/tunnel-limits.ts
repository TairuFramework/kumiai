import { onAbort } from '@sozai/async'
import type { Now } from '@sozai/runtime'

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
export const MEMBER_OPENINGS = { burst: 5, perSecond: 1 }
export const DEVICE_OPENINGS = { burst: 32, perSecond: 3 }
export const DEVICE_REPEATS = { burst: 2, perSecond: 2 }
export const ANSWER_REPEAT_MS = 1000
export const REMEMBERED_OPENINGS = 256
export const REFUSAL_LIFETIME_MS = 30_000
export const ACCEPT_TIMEOUT_MS = 5000
export const PROTOCOL_ACCEPT_CALLS = 4
export const MEMBER_ACCEPT_CALLS = 8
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

export type TunnelBucketRate = { burst: number; perSecond: number }
export type TunnelBucketParams = TunnelBucketRate & { now: Now }
export type TunnelBucket = { has(): boolean; take(): void; tryTake(): boolean; isFull(): boolean }

export function createTunnelBucket({ burst, perSecond, now }: TunnelBucketParams): TunnelBucket {
  let tokens = burst
  let filledAt = now()
  const refill = () => {
    const at = now()
    tokens = Math.min(burst, tokens + (Math.max(0, at - filledAt) * perSecond) / 1000)
    filledAt = at
  }
  const has = () => {
    refill()
    return tokens >= 1
  }
  const take = () => {
    tokens--
  }
  return {
    has,
    take,
    tryTake: () => {
      const isAllowed = has()
      if (isAllowed) take()
      return isAllowed
    },
    isFull: () => {
      refill()
      return tokens === burst
    },
  }
}

export type TunnelOpeningRate = { tryTake(memberDID: string): boolean; size(): number }

export function createTunnelOpeningRate({ now }: { now: Now }): TunnelOpeningRate {
  const device = createTunnelBucket({ ...DEVICE_OPENINGS, now })
  const members = new Map<string, TunnelBucket>()
  return {
    size: () => members.size,
    tryTake: (memberDID) => {
      for (const [known, bucket] of [...members]) if (bucket.isFull()) members.delete(known)
      if (!device.has()) return false
      const member = members.get(memberDID) ?? createTunnelBucket({ ...MEMBER_OPENINGS, now })
      if (!member.tryTake()) return false
      device.take()
      members.set(memberDID, member)
      return true
    },
  }
}

export type DeviceTunnelSlots = {
  incoming: TunnelSlots
  outgoing: TunnelSlots
  senders: KeyedTunnelSlots
  accepts: TunnelSlots
  memberAccepts: KeyedTunnelSlots
  openings: TunnelOpeningRate
  repeats: TunnelBucket
}

export function createDeviceTunnelSlots({ now }: { now: Now }): DeviceTunnelSlots {
  return {
    incoming: createTunnelSlots(INCOMING_CHECKS),
    outgoing: createTunnelSlots(OUTGOING_ATTEMPTS),
    senders: createKeyedTunnelSlots(SENDER_CHECKS),
    accepts: createTunnelSlots(DEVICE_ACCEPT_CALLS),
    memberAccepts: createKeyedTunnelSlots(MEMBER_ACCEPT_CALLS),
    openings: createTunnelOpeningRate({ now }),
    repeats: createTunnelBucket({ ...DEVICE_REPEATS, now }),
  }
}
