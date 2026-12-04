import { hkdf } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U } from '@sozai/codec'

const TOPIC_INFO_PREFIX = 'kumiai/topic/v1'
const SEP = '\0'
const TOPIC_ID_BYTES = 32

function encodeEpoch(epoch: number): Uint8Array {
  const bytes = new Uint8Array(8)
  new DataView(bytes.buffer).setBigUint64(0, BigInt(epoch), true)
  return bytes
}

function assertComponent(value: string, name: string): void {
  if (value.includes('\0')) {
    throw new Error(`deriveTopicID: ${name} must not contain a NUL byte`)
  }
  if (!value.isWellFormed()) {
    throw new Error(`deriveTopicID: ${name} must be well-formed UTF-16 (no lone surrogates)`)
  }
}

function assertEpoch(epoch: number): void {
  if (!Number.isSafeInteger(epoch) || epoch < 0) {
    throw new Error(`deriveTopicID: epoch must be a non-negative safe integer, got ${epoch}`)
  }
}

export type DeriveTopicIDParams = {
  secret: Uint8Array
  epoch: number
  label: string
  scope?: string
}

export function deriveTopicID({ secret, epoch, label, scope = '' }: DeriveTopicIDParams): string {
  assertEpoch(epoch)
  assertComponent(label, 'label')
  assertComponent(scope, 'scope')

  const info = fromUTF(`${TOPIC_INFO_PREFIX}${SEP}${label}${SEP}${scope}`)
  const okm = hkdf(sha256, secret, encodeEpoch(epoch), info, TOPIC_ID_BYTES)
  return toB64U(okm)
}
