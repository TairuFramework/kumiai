import { toB64 } from '@sozai/codec'
import { mlsMessageDecoder, wireformats } from 'ts-mls'

/** Canonical base64 KeyPackageRefs named by a framed MLSMessage(Welcome). */
export function welcomeKeyPackageRefs(welcome: Uint8Array): Array<string> {
  const result = mlsMessageDecoder(welcome, 0)
  if (
    result == null ||
    result[1] !== welcome.length ||
    result[0].wireformat !== wireformats.mls_welcome
  ) {
    throw new Error('welcomeKeyPackageRefs: expected a framed MLSMessage(Welcome)')
  }
  return result[0].welcome.secrets.map((secret) => toB64(secret.newMember))
}
