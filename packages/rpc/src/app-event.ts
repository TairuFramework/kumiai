import { toUTF } from '@sozai/codec'

export type AppEvent = { prc: string; data: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function readAppEvent(bytes: Uint8Array): AppEvent | undefined {
  let message: unknown
  try {
    message = JSON.parse(toUTF(bytes))
  } catch {
    return
  }
  if (!isRecord(message) || !isRecord(message.payload)) return
  const { typ, prc, data } = message.payload
  if (typ !== 'event' || typeof prc !== 'string') return
  return { prc, data: data ?? {} }
}
