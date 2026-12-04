import type { SignatureAlgorithmName } from '@kokuin/crypto'
import { x25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'

import { i2osp, labeledExpand, labeledExtract } from './hpke-primitives.js'

export type KemKeyPair = { privateKey: Uint8Array; publicKey: Uint8Array }
export type KemEncapParams = {
  recipientPublicKey: Uint8Array
  randomBytes: (n: number) => Uint8Array
}
export type KemEncapResult = { sharedSecret: Uint8Array; enc: Uint8Array }
export type KemDecapParams = { enc: Uint8Array; recipientPrivateKey: Uint8Array }
export type KemDescriptor = {
  name: string
  id: number
  publicKeyLength: number
  encLength: number
  secretLength: number
  encap(params: KemEncapParams): KemEncapResult
  decap(params: KemDecapParams): Uint8Array
  deriveKeyPair(ikm: Uint8Array): KemKeyPair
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
  kem: KemDescriptor
  signature: SignatureSchemeDescriptor
}

function kemSuiteID(id: number): Uint8Array {
  return concatBytes(new TextEncoder().encode('KEM'), i2osp(id, 2))
}

type ExtractAndExpandParams = {
  dh: Uint8Array
  kemContext: Uint8Array
  suiteID: Uint8Array
  secretLength: number
}

function extractAndExpand({
  dh,
  kemContext,
  suiteID,
  secretLength,
}: ExtractAndExpandParams): Uint8Array {
  const prk = labeledExtract(sha256, new Uint8Array(0), 'shared_secret', dh, suiteID)
  return labeledExpand(sha256, prk, 'shared_secret', kemContext, secretLength, suiteID)
}

type CreateDHKEMX25519Params = { id: number }

export function createDHKEMX25519({ id }: CreateDHKEMX25519Params): KemDescriptor {
  const secretLength = 32
  const suiteID = kemSuiteID(id)
  return {
    name: 'DHKEM-X25519-HKDF-SHA256',
    id,
    publicKeyLength: 32,
    encLength: 32,
    secretLength,
    encap({ recipientPublicKey, randomBytes }) {
      const ek = randomBytes(secretLength)
      const enc = x25519.getPublicKey(ek)
      const dh = x25519.getSharedSecret(ek, recipientPublicKey)
      const kemContext = concatBytes(enc, recipientPublicKey)
      const sharedSecret = extractAndExpand({
        dh,
        kemContext,
        suiteID,
        secretLength,
      })
      return { sharedSecret, enc }
    },
    decap({ enc, recipientPrivateKey }) {
      const dh = x25519.getSharedSecret(recipientPrivateKey, enc)
      const recipientPublicKey = x25519.getPublicKey(recipientPrivateKey)
      const kemContext = concatBytes(enc, recipientPublicKey)
      return extractAndExpand({
        dh,
        kemContext,
        suiteID,
        secretLength,
      })
    },
    deriveKeyPair(ikm) {
      const dkpPRK = labeledExtract(sha256, new Uint8Array(0), 'dkp_prk', ikm, suiteID)
      const privateKey = labeledExpand(
        sha256,
        dkpPRK,
        'sk',
        new Uint8Array(0),
        secretLength,
        suiteID,
      )
      return { privateKey, publicKey: x25519.getPublicKey(privateKey) }
    },
  }
}

export const DHKEM_X25519_HKDF_SHA256: KemDescriptor = createDHKEMX25519({ id: 0x0020 })

export const ED25519_SCHEME: SignatureSchemeDescriptor = {
  name: 'Ed25519',
  keyAlgorithm: 'EdDSA',
  seedLength: 32,
}

export const MLS_LEAF_KEY_ALGORITHM: SignatureAlgorithmName = 'EdDSA'

export const CIPHERSUITES: ReadonlyArray<CiphersuiteDescriptor> = [
  {
    id: 1,
    hash: 'SHA-256',
    kdf: 'HKDF-SHA256',
    aead: 'AES128GCM',
    kem: DHKEM_X25519_HKDF_SHA256,
    signature: ED25519_SCHEME,
  },
  {
    id: 3,
    hash: 'SHA-256',
    kdf: 'HKDF-SHA256',
    aead: 'CHACHA20POLY1305',
    kem: DHKEM_X25519_HKDF_SHA256,
    signature: ED25519_SCHEME,
  },
]
