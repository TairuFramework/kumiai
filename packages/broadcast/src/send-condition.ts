import type { BroadcastMessage } from './transport.js'

const conditions = new WeakMap<BroadcastMessage, () => boolean>()

export function sendWhile(message: BroadcastMessage, isWanted: () => boolean): BroadcastMessage {
  conditions.set(message, isWanted)
  return message
}

export function isStillWanted(message: BroadcastMessage): boolean {
  return conditions.get(message)?.() ?? true
}
