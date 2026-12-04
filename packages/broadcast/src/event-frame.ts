import { type BroadcastMessage, encodeFrame } from './transport.js'

export type BuildEventMessageParams = {
  prc: string
  data?: Record<string, unknown>
}

export function buildEventMessage({ prc, data = {} }: BuildEventMessageParams): BroadcastMessage {
  return { payload: { typ: 'event', prc, data } }
}

export type EncodeEventFrameParams = {
  prc: string
  data?: Record<string, unknown>
}

export function encodeEventFrame({ prc, data = {} }: EncodeEventFrameParams): Uint8Array {
  return encodeFrame(buildEventMessage({ prc, data }))
}
