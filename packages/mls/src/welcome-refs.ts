import { toB64 } from '@sozai/codec'
import { decode, mlsMessageDecoder, type Welcome, wireformats } from 'ts-mls'

export function welcomeKeyPackageRefs(welcome: Uint8Array | Welcome): Array<string> {
  let resolved: unknown = welcome
  if (welcome instanceof Uint8Array) {
    const decoded = decode(mlsMessageDecoder, welcome)
    if (decoded == null || decoded.wireformat !== wireformats.mls_welcome) {
      throw new Error('welcomeKeyPackageRefs: expected a framed MLSMessage(Welcome)')
    }
    resolved = decoded.welcome
  }
  const secrets = (resolved as Welcome | undefined)?.secrets
  if (!Array.isArray(secrets)) {
    throw new Error('welcomeKeyPackageRefs: not a Welcome')
  }
  return secrets.map((secret) => toB64(secret.newMember))
}
