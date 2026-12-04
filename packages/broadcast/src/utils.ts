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
