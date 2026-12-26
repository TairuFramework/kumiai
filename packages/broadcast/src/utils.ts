import type { BroadcastHandler, SuppressibleHandler } from './responder.js'

export function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

export function defaultJitter(maxMs: number): number {
  return Math.floor(Math.random() * (maxMs + 1))
}

export function defaultRandomID(): string {
  return globalThis.crypto.randomUUID()
}

export function isSuppressible(handler: BroadcastHandler): handler is SuppressibleHandler {
  return (handler as SuppressibleHandler).suppress != null
}

export type AcceptReply = (value: unknown) => boolean

export function isAcceptedReply(acceptReply: AcceptReply | undefined, value: unknown): boolean {
  if (acceptReply == null) return true
  try {
    return acceptReply(value)
  } catch {
    return false
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
