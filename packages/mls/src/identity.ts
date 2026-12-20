import type { MultiKeyIdentity, OwnIdentity, SigningIdentity } from '@kokuin/token'
import { normalizeDID } from '@kokuin/token'

export type MLSIdentity = OwnIdentity | MultiKeyIdentity
export type LeafKeyPair = { publicKey: Uint8Array; privateKey: Uint8Array }
export type AuthorityIdentity = SigningIdentity & Pick<MultiKeyIdentity, 'signAuthorityToken'>

export function leafKeyPair(identity: MLSIdentity): LeafKeyPair {
  return 'writeKey' in identity ? identity.writeKey : identity
}

export function authorityIdentity(identity: SigningIdentity): AuthorityIdentity {
  if (!('signAuthorityToken' in identity) || typeof identity.signAuthorityToken !== 'function') {
    throw new Error('MLS authority signing requires an identity with signAuthorityToken')
  }
  return identity as AuthorityIdentity
}

export function assertGroupAuthority(params: {
  identity: AuthorityIdentity
  memberDID: string
}): void {
  if (normalizeDID(params.identity.id) !== normalizeDID(params.memberDID)) {
    throw new Error('MLS authority identity must match the group member DID')
  }
  authorityIdentity(params.identity)
}
