import { gcm } from '@noble/ciphers/aes.js'
import { p256 } from '@noble/curves/nist.js'
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes, randomBytes } from '@noble/hashes/utils.js'
import { fromB64U } from '@sozai/codec'

export const WAKE_HINT_VERSION = 1

export const WAKE_RECORD_SIZE = 512

export type WakeHint = {
  topicID: string
  sequenceID: string
  count: number
}

export type WakeRecipient = {
  publicKey: Uint8Array
  authSecret: Uint8Array
}

export type WakeOpener = {
  privateKey: Uint8Array
  authSecret: Uint8Array
}

export function wakeRecipientKeyProblem(keys: {
  publicKey: string
  authSecret: string
}): string | null {
  let publicKey: Uint8Array
  let authSecret: Uint8Array
  try {
    publicKey = fromB64U(keys.publicKey)
    authSecret = fromB64U(keys.authSecret)
  } catch {
    return 'publicKey and authSecret must be base64url'
  }
  if (publicKey.length !== 65) {
    return 'publicKey must be a 65-byte uncompressed P-256 point'
  }
  try {
    p256.Point.fromBytes(publicKey)
  } catch {
    return 'publicKey is not a point on P-256'
  }
  if (authSecret.length !== 16) {
    return 'authSecret must be 16 bytes'
  }
  return null
}

const KEY_INFO_PREFIX = new TextEncoder().encode('WebPush: info')
const CEK_INFO = new TextEncoder().encode('Content-Encoding: aes128gcm\0')
const NONCE_INFO = new TextEncoder().encode('Content-Encoding: nonce\0')
const RECORD_DELIMITER = 2

type DeriveKeysParams = {
  sharedSecret: Uint8Array
  authSecret: Uint8Array
  uaPublic: Uint8Array
  asPublic: Uint8Array
  salt: Uint8Array
}

function deriveKeys({ sharedSecret, authSecret, uaPublic, asPublic, salt }: DeriveKeysParams): {
  cek: Uint8Array
  nonce: Uint8Array
} {
  const prkKey = extract(sha256, sharedSecret, authSecret)
  const keyInfo = concatBytes(KEY_INFO_PREFIX, new Uint8Array([0]), uaPublic, asPublic)
  const ikm = expand(sha256, prkKey, keyInfo, 32)
  const prk = extract(sha256, ikm, salt)
  return {
    cek: expand(sha256, prk, CEK_INFO, 16),
    nonce: expand(sha256, prk, NONCE_INFO, 12),
  }
}

export type SealRecordParams = {
  record: Uint8Array
  recordSize: number
  recipient: WakeRecipient
  overrides?: { senderPrivateKey?: Uint8Array; salt?: Uint8Array }
}

export function sealRecord({
  record,
  recordSize,
  recipient,
  overrides = {},
}: SealRecordParams): Uint8Array {
  const senderPrivate = overrides.senderPrivateKey ?? p256.utils.randomSecretKey()
  const senderPublic = p256.getPublicKey(senderPrivate, false)
  const salt = overrides.salt ?? randomBytes(16)
  const shared = p256.getSharedSecret(senderPrivate, recipient.publicKey, false).slice(1, 33)
  const { cek, nonce } = deriveKeys({
    sharedSecret: shared,
    authSecret: recipient.authSecret,
    uaPublic: recipient.publicKey,
    asPublic: senderPublic,
    salt,
  })

  const rs = new Uint8Array(4)
  new DataView(rs.buffer).setUint32(0, recordSize)
  const header = concatBytes(salt, rs, new Uint8Array([senderPublic.length]), senderPublic)
  return concatBytes(header, gcm(cek, nonce).encrypt(record))
}

export type SealWakeHintParams = {
  hint: WakeHint
  recipient: WakeRecipient
}

export function sealWakeHint({ hint, recipient }: SealWakeHintParams): Uint8Array {
  const recordLength = WAKE_RECORD_SIZE - 17

  const plaintext = new TextEncoder().encode(JSON.stringify({ v: WAKE_HINT_VERSION, ...hint }))
  if (plaintext.length + 1 > recordLength) {
    throw new Error(`Wake hint too large: ${plaintext.length + 1} > ${recordLength}`)
  }
  const record = new Uint8Array(recordLength)
  record.set(plaintext, 0)
  record[plaintext.length] = RECORD_DELIMITER

  return sealRecord({ record, recordSize: WAKE_RECORD_SIZE, recipient })
}

function parseHint(bytes: Uint8Array): unknown {
  try {
    return JSON.parse(new TextDecoder().decode(bytes))
  } catch {
    // biome-ignore lint/style/useErrorCause: the parser's error quotes the hint.
    throw new Error('Malformed wake hint')
  }
}

export type OpenWakeHintParams = {
  body: Uint8Array
  opener: WakeOpener
}

export function openWakeHint({ body, opener }: OpenWakeHintParams): WakeHint {
  const salt = body.subarray(0, 16)
  const keyIDLength = body[20]
  if (keyIDLength == null) {
    throw new Error('Wake body truncated')
  }
  const senderPublic = body.subarray(21, 21 + keyIDLength)
  const ciphertext = body.subarray(21 + keyIDLength)

  const uaPublic = p256.getPublicKey(opener.privateKey, false)
  const shared = p256.getSharedSecret(opener.privateKey, senderPublic, false).slice(1, 33)
  const { cek, nonce } = deriveKeys({
    sharedSecret: shared,
    authSecret: opener.authSecret,
    uaPublic,
    asPublic: senderPublic,
    salt,
  })
  const record = gcm(cek, nonce).decrypt(ciphertext)

  let end = record.length
  while (end > 0 && record[end - 1] === 0) end--
  if (record[end - 1] !== RECORD_DELIMITER) {
    throw new Error('Wake body has no record delimiter')
  }
  const parsed = parseHint(record.subarray(0, end - 1))
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('Malformed wake hint')
  }
  if (!('v' in parsed) || parsed.v !== WAKE_HINT_VERSION) {
    throw new Error('Unsupported wake hint version')
  }
  if (
    !('topicID' in parsed && 'sequenceID' in parsed && 'count' in parsed) ||
    typeof parsed.topicID !== 'string' ||
    typeof parsed.sequenceID !== 'string' ||
    typeof parsed.count !== 'number'
  ) {
    throw new Error('Malformed wake hint')
  }
  return { topicID: parsed.topicID, sequenceID: parsed.sequenceID, count: parsed.count }
}
