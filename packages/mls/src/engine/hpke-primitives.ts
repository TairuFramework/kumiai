import { expand as hkdfExpand, extract as hkdfExtract } from '@noble/hashes/hkdf.js'
import type { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'

export type HashFn = typeof sha256 | typeof sha384 | typeof sha512

export function i2osp(value: number, w: number): Uint8Array {
  const result = new Uint8Array(w)
  let n = value
  for (let i = w - 1; i >= 0 && n > 0; i--) {
    result[i] = n & 0xff
    n >>>= 8
  }
  return result
}

export type LabeledExtractParams = {
  hash: HashFn
  salt: Uint8Array
  label: string
  ikm: Uint8Array
  suiteID: Uint8Array
}

export function labeledExtract({
  hash,
  salt,
  label,
  ikm,
  suiteID,
}: LabeledExtractParams): Uint8Array {
  const labeledIKM = concatBytes([
    new TextEncoder().encode('HPKE-v1'),
    suiteID,
    new TextEncoder().encode(label),
    ikm,
  ])
  return hkdfExtract(hash, labeledIKM, salt)
}

export type LabeledExpandParams = {
  hash: HashFn
  prk: Uint8Array
  label: string
  info: Uint8Array
  len: number
  suiteID: Uint8Array
}

export function labeledExpand({
  hash,
  prk,
  label,
  info,
  len,
  suiteID,
}: LabeledExpandParams): Uint8Array {
  const labeledInfo = concatBytes([
    i2osp(len, 2),
    new TextEncoder().encode('HPKE-v1'),
    suiteID,
    new TextEncoder().encode(label),
    info,
  ])
  return hkdfExpand(hash, prk, labeledInfo, len)
}
