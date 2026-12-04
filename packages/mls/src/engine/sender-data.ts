import { concatBytes } from '@sozai/bytes'

import { nativeContext } from './native-state.js'
import type { EngineContext } from './state.js'

export type PrivateCommitFrame = {
  groupId: Uint8Array
  epoch: bigint
  contentType: number
  encryptedSenderData: Uint8Array
  ciphertext: Uint8Array
  authenticatedData: Uint8Array
}

const LABEL_PREFIX = new TextEncoder().encode('MLS 1.0 ')

function uint16(n: number): Uint8Array {
  return new Uint8Array([(n >> 8) & 0xff, n & 0xff])
}

function uint64(n: bigint): Uint8Array {
  const out = new Uint8Array(8)
  let value = n
  for (let i = 7; i >= 0; i--) {
    out[i] = Number(value & 0xffn)
    value >>= 8n
  }
  return out
}

export function varLen(data: Uint8Array): Uint8Array {
  const len = data.length
  let prefix: Uint8Array
  if (len < 64) {
    prefix = new Uint8Array([len & 0x3f])
  } else if (len < 16384) {
    prefix = new Uint8Array([((len >> 8) & 0x3f) | 0x40, len & 0xff])
  } else if (len < 0x40000000) {
    prefix = new Uint8Array([
      ((len >> 24) & 0x3f) | 0x80,
      (len >> 16) & 0xff,
      (len >> 8) & 0xff,
      len & 0xff,
    ])
  } else {
    throw new Error('sender-data: length too large to encode')
  }
  return concatBytes([prefix, data])
}

export type ExpandWithLabelParams = {
  context: EngineContext
  secret: Uint8Array
  label: string
  labelContext: Uint8Array
  length: number
}

export function expandWithLabel({
  context,
  secret,
  label,
  labelContext,
  length,
}: ExpandWithLabelParams): Promise<Uint8Array> {
  const kdfLabel = concatBytes([
    uint16(length),
    varLen(concatBytes([LABEL_PREFIX, new TextEncoder().encode(label)])),
    varLen(labelContext),
  ])
  return nativeContext(context).cipherSuite.kdf.expand(secret, kdfLabel, length)
}

function sample(context: EngineContext, ciphertext: Uint8Array): Uint8Array {
  const size = nativeContext(context).cipherSuite.kdf.size
  return ciphertext.length < size ? ciphertext : ciphertext.subarray(0, size)
}

export type ReadSenderLeafIndexParams = {
  context: EngineContext
  senderDataSecret: Uint8Array
  pm: PrivateCommitFrame
}

export async function readSenderLeafIndex({
  context,
  senderDataSecret,
  pm,
}: ReadSenderLeafIndexParams): Promise<number | null> {
  const { hpke } = nativeContext(context).cipherSuite
  const sampled = sample(nativeContext(context), pm.ciphertext)
  const key = await expandWithLabel({
    context: nativeContext(context),
    secret: senderDataSecret,
    label: 'key',
    labelContext: sampled,
    length: hpke.keyLength,
  })
  const nonce = await expandWithLabel({
    context: nativeContext(context),
    secret: senderDataSecret,
    label: 'nonce',
    labelContext: sampled,
    length: hpke.nonceLength,
  })

  const aad = concatBytes([
    varLen(pm.groupId),
    uint64(pm.epoch),
    new Uint8Array([pm.contentType & 0xff]),
  ])
  let plaintext: Uint8Array
  try {
    plaintext = await hpke.decryptAead(key, nonce, aad, pm.encryptedSenderData)
  } catch {
    return null
  }

  if (plaintext.length < 4) return null
  return new DataView(plaintext.buffer, plaintext.byteOffset, plaintext.byteLength).getUint32(0)
}
