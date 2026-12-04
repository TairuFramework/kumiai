import { concatBytes, equalBytes } from '@sozai/bytes'
import { decode, encode, mlsMessageDecoder, mlsMessageEncoder, wireformats } from 'ts-mls'

import { LEDGER_HEAD_EXTENSION_TYPE } from '../anchor.js'
import { varLen } from './sender-data.js'
import type { EngineContext } from './state.js'

const utf8 = new TextEncoder()
const GROUP_INFO_TBS_LABEL = utf8.encode('MLS 1.0 GroupInfoTBS')

/**
 * Decode a framed MLSMessage(GroupInfo), refusing any encoding but the canonical one.
 * ts-mls accepts nonminimal lengths and ignores trailing bytes; requiring the
 * re-encoding to equal the input makes the bytes the attestation digests the bytes
 * the signature covers.
 */
export function decodeCanonicalGroupInfo(bytes: Uint8Array) {
  const message = decode(mlsMessageDecoder, bytes)
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Invalid GroupInfo')
  if (!equalBytes(encode(mlsMessageEncoder, message), bytes))
    throw new Error('GroupInfo is not canonically encoded')
  const extension = message.groupInfo.groupContext.extensions.find(
    (held) => held.extensionType === LEDGER_HEAD_EXTENSION_TYPE,
  )
  return {
    signature: message.groupInfo.signature,
    ledgerHeadData: extension?.extensionData instanceof Uint8Array ? extension.extensionData : null,
  }
}

/**
 * Whether `publicKey` signed this canonical framed GroupInfo (RFC 9420 §12.4.3).
 * ts-mls exports no GroupInfoTBS encoder; the TBS is the frame minus its 4-byte
 * MLSMessage header and trailing `signature<V>` field.
 */
export async function isSignedBy(
  groupInfo: Uint8Array,
  signature: Uint8Array,
  publicKey: Uint8Array,
  context: EngineContext,
): Promise<boolean> {
  const tail = varLen(signature)
  if (groupInfo.length < 4 + tail.length) return false
  const tbsEnd = groupInfo.length - tail.length
  if (!equalBytes(groupInfo.subarray(tbsEnd), tail)) return false
  const content = concatBytes([varLen(GROUP_INFO_TBS_LABEL), varLen(groupInfo.subarray(4, tbsEnd))])
  try {
    return await context.cipherSuite.signature.verify(publicKey, content, signature)
  } catch {
    return false
  }
}

export async function generateRecoveryKeyPair(context: EngineContext) {
  const { hpke } = context.cipherSuite
  const keyPair = await hpke.generateKeyPair()
  const ephemeralPublicKey = await hpke.exportPublicKey(keyPair.publicKey)
  const ephemeralPrivateKey = await hpke.exportPrivateKey(keyPair.privateKey)
  return { ephemeralPublicKey, ephemeralPrivateKey }
}
export async function sealRecovery(
  context: EngineContext,
  publicKey: Uint8Array,
  plaintext: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
) {
  const { hpke } = context.cipherSuite
  return hpke.seal(await hpke.importPublicKey(publicKey), plaintext, info, aad)
}
export async function openRecovery(
  context: EngineContext,
  privateBytes: Uint8Array,
  enc: Uint8Array,
  ct: Uint8Array,
  info: Uint8Array,
  aad: Uint8Array,
  fail: (cause: unknown) => Error,
): Promise<Uint8Array> {
  const { hpke } = context.cipherSuite
  const privateKey = await hpke.importPrivateKey(privateBytes)
  try {
    return await hpke.open(privateKey, enc, ct, info, aad)
  } catch (cause) {
    throw fail(cause)
  }
}

export async function deriveRecoverySecret(
  context: EngineContext,
  groupID: Uint8Array,
  anchor: Uint8Array,
): Promise<Uint8Array> {
  const { kdf } = context.cipherSuite
  return await kdf.expand(await kdf.extract(groupID, anchor), utf8.encode('kumiai/recovery/v1'), 32)
}
