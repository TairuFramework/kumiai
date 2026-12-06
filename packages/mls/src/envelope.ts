export const CONTROL_ENVELOPE_VERSION = 1

const utf8Encode = new TextEncoder()
const utf8Decode = new TextDecoder()

export type ControlEnvelope = {
  v: 1
  tokens?: Array<string>
  entries?: Array<string>
  app?: unknown
}

export type DecodeResult = { ok: true; envelope: ControlEnvelope } | { ok: false; reason: string }

export function encodeControlEnvelope(envelope: ControlEnvelope): Uint8Array {
  const json: ControlEnvelope = { v: envelope.v }
  if (envelope.entries !== undefined) {
    json.entries = envelope.entries
  }
  if (envelope.tokens !== undefined) json.tokens = envelope.tokens
  if (envelope.app !== undefined) {
    json.app = envelope.app
  }
  return utf8Encode.encode(JSON.stringify(json))
}

function isStringArray(value: unknown): value is Array<string> {
  return Array.isArray(value) && value.every((entry) => typeof entry === 'string')
}

export function decodeControlEnvelope(bytes: Uint8Array): DecodeResult {
  if (bytes.length === 0) {
    return { ok: true, envelope: { v: CONTROL_ENVELOPE_VERSION } }
  }

  let value: unknown
  try {
    value = JSON.parse(utf8Decode.decode(bytes))
  } catch {
    return { ok: false, reason: 'control envelope is not valid JSON' }
  }

  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return { ok: false, reason: 'control envelope is not a JSON object' }
  }
  const obj = value as Record<string, unknown>

  if (obj.v !== CONTROL_ENVELOPE_VERSION) {
    return { ok: false, reason: `unsupported control envelope version: ${String(obj.v)}` }
  }

  const envelope: ControlEnvelope = { v: CONTROL_ENVELOPE_VERSION }

  if ('entries' in obj) {
    if (!isStringArray(obj.entries)) {
      return { ok: false, reason: 'control envelope entries is not an array of strings' }
    }
    envelope.entries = obj.entries
  }

  if ('tokens' in obj) {
    if (!isStringArray(obj.tokens))
      return { ok: false, reason: 'control envelope tokens is not an array of strings' }
    envelope.tokens = obj.tokens
  }
  if ('app' in obj) {
    envelope.app = obj.app
  }

  return { ok: true, envelope }
}
