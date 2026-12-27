import { hmac } from '@noble/hashes/hmac.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF } from '@sozai/codec'

export const FAKE_BASE_SECRET = new Uint8Array(32).fill(0xab)

export type FakeEpochSecretParams = {
  epoch: number
  label: string
  length?: number
  base?: Uint8Array
}

export function fakeEpochSecret({
  epoch,
  label,
  length = FAKE_BASE_SECRET.length,
  base = FAKE_BASE_SECRET,
}: FakeEpochSecretParams): Uint8Array {
  const epochKey = hmac(sha256, base, fromUTF(`epoch:${epoch}`))
  const out = new Uint8Array(length)
  for (let offset = 0, block = 0; offset < length; offset += 32, block++) {
    out.set(
      hmac(sha256, epochKey, fromUTF(`${label}:${length}:${block}`)).subarray(0, length - offset),
      offset,
    )
  }
  return out
}
