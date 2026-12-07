import type { SignatureAlgorithmName } from '@kokuin/crypto'

import { XWING_KEM } from './xwing.js'

export type KEMKeyPair = { privateKey: Uint8Array; publicKey: Uint8Array }
export type KEMEncapParams = {
  recipientPublicKey: Uint8Array
  randomBytes: (n: number) => Uint8Array
}
export type KEMEncapResult = { sharedSecret: Uint8Array; enc: Uint8Array }
export type KEMDecapParams = { enc: Uint8Array; recipientPrivateKey: Uint8Array }
export type KEMDescriptor = {
  name: string
  id: number
  publicKeyLength: number
  encLength: number
  secretLength: number
  privateKeyLength: number
  publicKeyFromPrivate(privateKey: Uint8Array): Uint8Array
  encap(params: KEMEncapParams): KEMEncapResult
  decap(params: KEMDecapParams): Uint8Array
  deriveKeyPair(ikm: Uint8Array): KEMKeyPair
}
export type SignatureSchemeDescriptor = {
  name: string
  keyAlgorithm: SignatureAlgorithmName
  seedLength: number
}
export type CiphersuiteDescriptor = {
  id: number
  hash: string
  kdf: string
  aead: string
  kem: KEMDescriptor
  signature: SignatureSchemeDescriptor
}

export const ED25519_SCHEME: SignatureSchemeDescriptor = {
  name: 'Ed25519',
  keyAlgorithm: 'EdDSA',
  seedLength: 32,
}

export const MLS_LEAF_KEY_ALGORITHM: SignatureAlgorithmName = 'EdDSA'

export const MLS_CIPHERSUITE_NAME = 'MLS_256_XWING_AES256GCM_SHA512_Ed25519'
export const MLS_CIPHERSUITE_ID = 0xf00d

export const CIPHERSUITES: ReadonlyArray<CiphersuiteDescriptor> = [
  {
    id: MLS_CIPHERSUITE_ID,
    hash: 'SHA-512',
    kdf: 'HKDF-SHA512',
    aead: 'AES256GCM',
    kem: XWING_KEM,
    signature: ED25519_SCHEME,
  },
]
