import { assertFrameFits } from './frame-size.js'

export const HANDSHAKE_MAGIC = Uint8Array.from([0x45, 0x4b])

export const HANDSHAKE_VERSION = 1

const HEADER_LENGTH = HANDSHAKE_MAGIC.length + 2

export const HANDSHAKE_KIND = {
  commit: 0,
  recoveryRequest: 1,
  recoveryReply: 2,
  ledgerRequest: 3,
  ledgerReply: 4,
  recoveryConfirmRequest: 5,
  recoveryVerdict: 6,
} as const

export type HandshakeKind = (typeof HANDSHAKE_KIND)[keyof typeof HANDSHAKE_KIND]

const KINDS = new Set<number>(Object.values(HANDSHAKE_KIND))

function isHandshakeKind(value: number): value is HandshakeKind {
  return KINDS.has(value)
}

export type EncodeHandshakeFrameParams = {
  kind: HandshakeKind
  payload: Uint8Array
}

export function encodeHandshakeFrame({ kind, payload }: EncodeHandshakeFrameParams): Uint8Array {
  const frame = new Uint8Array(HEADER_LENGTH + payload.length)
  frame.set(HANDSHAKE_MAGIC, 0)
  frame[HANDSHAKE_MAGIC.length] = HANDSHAKE_VERSION
  frame[HANDSHAKE_MAGIC.length + 1] = kind
  frame.set(payload, HEADER_LENGTH)
  if (kind === HANDSHAKE_KIND.recoveryConfirmRequest || kind === HANDSHAKE_KIND.recoveryVerdict) {
    assertFrameFits(frame)
  }
  return frame
}

export type DecodedHandshakeFrame = {
  version: number
  kind: HandshakeKind
  payload: Uint8Array
}

export function decodeHandshakeFrame(frame: Uint8Array): DecodedHandshakeFrame {
  if (frame.length < HEADER_LENGTH) {
    throw new Error('handshake frame is too short')
  }
  if (frame[0] !== HANDSHAKE_MAGIC[0] || frame[1] !== HANDSHAKE_MAGIC[1]) {
    throw new Error('handshake frame has a bad magic')
  }
  const version = frame[HANDSHAKE_MAGIC.length]
  const kind = frame[HANDSHAKE_MAGIC.length + 1]
  if (version === undefined || kind === undefined) {
    throw new Error('handshake frame is too short')
  }
  if (version !== HANDSHAKE_VERSION) {
    return { version, kind: kind as HandshakeKind, payload: frame.subarray(HEADER_LENGTH) }
  }
  if (!isHandshakeKind(kind)) {
    throw new Error(`unknown handshake kind: ${kind}`)
  }
  return { version, kind, payload: frame.subarray(HEADER_LENGTH) }
}
