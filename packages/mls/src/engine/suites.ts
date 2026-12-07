import type { SignatureAlgorithmName } from '@kokuin/crypto'
import { x25519 } from '@noble/curves/ed25519.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@sozai/bytes'

import { i2osp, labeledExpand, labeledExtract } from './hpke-primitives.js'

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

function kemSuiteID(id: number): Uint8Array {
  return concatBytes([new TextEncoder().encode('KEM'), i2osp(id, 2)])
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
  const prk = labeledExtract({
    hash: sha256,
    salt: new Uint8Array(0),
    label: 'eae_prk',
    ikm: dh,
    suiteID,
  })
  return labeledExpand({
    hash: sha256,
    prk,
    label: 'shared_secret',
    info: kemContext,
    len: secretLength,
    suiteID,
  })
}

type CreateDHKEMX25519Params = { id: number }

export function createDHKEMX25519({ id }: CreateDHKEMX25519Params): KEMDescriptor {
  const secretLength = 32
  const suiteID = kemSuiteID(id)
  return {
    name: 'DHKEM-X25519-HKDF-SHA256',
    id,
    publicKeyLength: 32,
    encLength: 32,
    secretLength,
    privateKeyLength: 32,
    publicKeyFromPrivate(privateKey) {
      return x25519.getPublicKey(privateKey)
    },
    encap({ recipientPublicKey, randomBytes }) {
      const ek = randomBytes(secretLength)
      const enc = x25519.getPublicKey(ek)
      const dh = x25519.getSharedSecret(ek, recipientPublicKey)
      const kemContext = concatBytes([enc, recipientPublicKey])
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
      const kemContext = concatBytes([enc, recipientPublicKey])
      return extractAndExpand({
        dh,
        kemContext,
        suiteID,
        secretLength,
      })
    },
    deriveKeyPair(ikm) {
      const dkpPRK = labeledExtract({
        hash: sha256,
        salt: new Uint8Array(0),
        label: 'dkp_prk',
        ikm,
        suiteID,
      })
      const privateKey = labeledExpand({
        hash: sha256,
        prk: dkpPRK,
        label: 'sk',
        info: new Uint8Array(0),
        len: secretLength,
        suiteID,
      })
      return { privateKey, publicKey: x25519.getPublicKey(privateKey) }
    },
  }
}

export const DHKEM_X25519_HKDF_SHA256: KEMDescriptor = createDHKEMX25519({ id: 0x0020 })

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
