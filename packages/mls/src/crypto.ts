/**
 * Pure @noble/* CryptoProvider for ts-mls.
 *
 * Replaces @hpke/core (which requires crypto.subtle) with direct use of:
 * - @noble/curves for X25519 ECDH and Ed25519 key generation
 * - a kokuin provider for Ed25519 signing and verification
 * - @noble/hashes for SHA-256/384/512 and HKDF
 * - @noble/ciphers for AES-GCM and ChaCha20-Poly1305
 *
 * This enables ts-mls to run on Hermes (React Native) where crypto.subtle is unavailable.
 */

import { type CryptoProvider as KokuinCryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { gcm } from '@noble/ciphers/aes.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519, x25519 } from '@noble/curves/ed25519.js'
import { expand as hkdfExpand, extract as hkdfExtract } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { constantTimeEqual } from '@sozai/bytes'
import { createRuntime, type Runtime } from '@sozai/runtime'
import type { CiphersuiteImpl, CryptoProvider, Hash, Hpke, Kdf, Rng, Signature } from 'ts-mls'

import { i2osp, labeledExpand, labeledExtract } from './hpke-primitives.js'
import {
  CIPHERSUITES,
  type CiphersuiteDescriptor,
  type SignatureSchemeDescriptor,
} from './suites.js'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

type HashFn = typeof sha256 | typeof sha384 | typeof sha512

function getHashFn(name: string): { hash: HashFn; size: number } {
  // Normalize: ts-mls uses both "SHA-256" and "SHA256" (from HKDF-SHA256)
  const normalized = name.replace('-', '')
  switch (normalized) {
    case 'SHA256':
      return { hash: sha256, size: 32 }
    case 'SHA384':
      return { hash: sha384, size: 48 }
    case 'SHA512':
      return { hash: sha512, size: 64 }
    default:
      throw new Error(`Unsupported hash: ${name}`)
  }
}

// ---------------------------------------------------------------------------
// Hash
// ---------------------------------------------------------------------------

function makeHash(hashName: string): Hash {
  const { hash } = getHashFn(hashName)
  return {
    async digest(data: Uint8Array): Promise<Uint8Array> {
      return hash(data)
    },
    async mac(key: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
      return hmac(hash, key, data)
    },
    async verifyMac(key: Uint8Array, mac: Uint8Array, data: Uint8Array): Promise<boolean> {
      const expected = hmac(hash, key, data)
      return constantTimeEqual(mac, expected)
    },
  }
}

// ---------------------------------------------------------------------------
// KDF (HKDF)
// ---------------------------------------------------------------------------

function makeKdf(kdfName: string): Kdf {
  const { hash, size } = getHashFn(kdfName.replace('HKDF-', ''))
  return {
    async extract(salt: Uint8Array, ikm: Uint8Array): Promise<Uint8Array> {
      return hkdfExtract(hash, ikm, salt)
    },
    async expand(prk: Uint8Array, info: Uint8Array, len: number): Promise<Uint8Array> {
      return hkdfExpand(hash, prk, info, len)
    },
    size,
  }
}

// ---------------------------------------------------------------------------
// Signature (Ed25519)
// ---------------------------------------------------------------------------

type MakeSignatureParams = {
  scheme: SignatureSchemeDescriptor
  crypto: KokuinCryptoProvider
  rng: Rng
}

function makeSignature({ scheme, crypto, rng }: MakeSignatureParams): Signature {
  if (scheme.name !== 'Ed25519') {
    throw new Error(`Unsupported signature algorithm: ${scheme.name}. Only Ed25519 is supported.`)
  }
  return {
    async sign(signKey: Uint8Array, message: Uint8Array): Promise<Uint8Array> {
      return await crypto.sign({ alg: scheme.keyAlgorithm, privateKey: signKey, message })
    },
    async verify(
      publicKey: Uint8Array,
      message: Uint8Array,
      signature: Uint8Array,
    ): Promise<boolean> {
      return await crypto.verify({ alg: scheme.keyAlgorithm, signature, message, publicKey })
    },
    async keygen(): Promise<{ publicKey: Uint8Array; signKey: Uint8Array }> {
      const signKey = ed25519.utils.randomSecretKey(rng.randomBytes(scheme.seedLength))
      return { signKey, publicKey: ed25519.getPublicKey(signKey) }
    },
  }
}

// ---------------------------------------------------------------------------
// RNG
// ---------------------------------------------------------------------------

function makeRng(runtime: Runtime, customRandomBytes?: (n: number) => Uint8Array): Rng {
  if (customRandomBytes != null) {
    return { randomBytes: customRandomBytes }
  }
  return {
    randomBytes(n: number): Uint8Array {
      return runtime.getRandomValues(new Uint8Array(n))
    },
  }
}

// ---------------------------------------------------------------------------
// HPKE (RFC 9180) — X25519 KEM + HKDF + AES-GCM / ChaCha20-Poly1305
// ---------------------------------------------------------------------------

type AEADCipher = (
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
) => {
  encrypt: (plaintext: Uint8Array) => Uint8Array
  decrypt: (ciphertext: Uint8Array) => Uint8Array
}

/** ts-mls expects CryptoKey-like objects; these wrap raw bytes to satisfy that shape. */
type NobleKey = { raw: Uint8Array; type: string }

function makeHpke(hpkeAlg: CiphersuiteDescriptor, rng: Rng): Hpke {
  const { kem } = hpkeAlg
  // AEAD parameters — dispatch on the suite's AEAD algorithm
  let aeadKeySize: number
  let createAEADCipher: AEADCipher
  switch (hpkeAlg.aead) {
    case 'AES128GCM':
      aeadKeySize = 16
      createAEADCipher = gcm
      break
    case 'AES256GCM':
      aeadKeySize = 32
      createAEADCipher = gcm
      break
    case 'CHACHA20POLY1305':
      aeadKeySize = 32
      createAEADCipher = chacha20poly1305
      break
    default:
      throw new Error(`Unsupported AEAD: ${hpkeAlg.aead}`)
  }
  const aeadNonceSize = 12

  // HPKE suite ID for the full suite (KDF + AEAD)
  const kdfID =
    hpkeAlg.kdf === 'HKDF-SHA256' ? 0x0001 : hpkeAlg.kdf === 'HKDF-SHA384' ? 0x0002 : 0x0003
  const aeadID =
    hpkeAlg.aead === 'AES128GCM' ? 0x0001 : hpkeAlg.aead === 'AES256GCM' ? 0x0002 : 0x0003
  const hpkeSuiteID = concatBytes(
    new TextEncoder().encode('HPKE'),
    i2osp(kem.id, 2),
    i2osp(kdfID, 2),
    i2osp(aeadID, 2),
  )

  const { hash: kdfHash } = getHashFn(hpkeAlg.kdf.replace('HKDF-', ''))

  function wrapPrivateKey(raw: Uint8Array): NobleKey {
    return { raw, type: 'private' }
  }

  function wrapPublicKey(raw: Uint8Array): NobleKey {
    return { raw, type: 'public' }
  }

  function unwrapKey(key: unknown): Uint8Array {
    if (key == null || typeof key !== 'object' || !('raw' in key)) {
      throw new Error('Invalid key: expected a wrapped key object with raw Uint8Array')
    }
    return (key as NobleKey).raw
  }

  /**
   * KeySchedule (RFC 9180 §5.1)
   */
  function keySchedule(
    sharedSecret: Uint8Array,
    info: Uint8Array,
  ): { key: Uint8Array; baseNonce: Uint8Array; exporterSecret: Uint8Array } {
    const mode = 0 // mode_base
    const pskIDHash = labeledExtract(
      kdfHash,
      new Uint8Array(0),
      'psk_id_hash',
      new Uint8Array(0),
      hpkeSuiteID,
    )
    const infoHash = labeledExtract(kdfHash, new Uint8Array(0), 'info_hash', info, hpkeSuiteID)
    const ksContext = concatBytes(new Uint8Array([mode]), pskIDHash, infoHash)

    const secret = labeledExtract(kdfHash, sharedSecret, 'secret', new Uint8Array(0), hpkeSuiteID)
    const key = labeledExpand(kdfHash, secret, 'key', ksContext, aeadKeySize, hpkeSuiteID)
    const baseNonce = labeledExpand(
      kdfHash,
      secret,
      'base_nonce',
      ksContext,
      aeadNonceSize,
      hpkeSuiteID,
    )
    const exporterSecret = labeledExpand(
      kdfHash,
      secret,
      'exp',
      ksContext,
      kdfHash.outputLen,
      hpkeSuiteID,
    )
    return { key, baseNonce, exporterSecret }
  }

  function aeadEncrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    aad: Uint8Array,
    plaintext: Uint8Array,
  ): Uint8Array {
    const cipher = createAEADCipher(key, nonce, aad)
    return cipher.encrypt(plaintext)
  }

  function aeadDecrypt(
    key: Uint8Array,
    nonce: Uint8Array,
    aad: Uint8Array,
    ciphertext: Uint8Array,
  ): Uint8Array {
    const cipher = createAEADCipher(key, nonce, aad)
    return cipher.decrypt(ciphertext)
  }

  return {
    async seal(
      publicKey: unknown,
      plaintext: Uint8Array,
      info: Uint8Array,
      aad?: Uint8Array,
    ): Promise<{ ct: Uint8Array; enc: Uint8Array }> {
      const { sharedSecret, enc } = kem.encap({
        recipientPublicKey: unwrapKey(publicKey),
        randomBytes: rng.randomBytes,
      })
      const { key, baseNonce } = keySchedule(sharedSecret, info)
      const ct = aeadEncrypt(key, baseNonce, aad ?? new Uint8Array(0), plaintext)
      return { ct, enc }
    },

    async open(
      privateKey: unknown,
      kemOutput: Uint8Array,
      ciphertext: Uint8Array,
      info: Uint8Array,
      aad?: Uint8Array,
    ): Promise<Uint8Array> {
      const sharedSecret = kem.decap({ enc: kemOutput, recipientPrivateKey: unwrapKey(privateKey) })
      const { key, baseNonce } = keySchedule(sharedSecret, info)
      return aeadDecrypt(key, baseNonce, aad ?? new Uint8Array(0), ciphertext)
    },

    async importPrivateKey(k: Uint8Array): Promise<unknown> {
      return wrapPrivateKey(k)
    },

    async importPublicKey(k: Uint8Array): Promise<unknown> {
      return wrapPublicKey(k)
    },

    async exportPublicKey(k: unknown): Promise<Uint8Array> {
      return unwrapKey(k)
    },

    async exportPrivateKey(k: unknown): Promise<Uint8Array> {
      return unwrapKey(k)
    },

    async encryptAead(
      key: Uint8Array,
      nonce: Uint8Array,
      aad: Uint8Array | undefined,
      plaintext: Uint8Array,
    ): Promise<Uint8Array> {
      return aeadEncrypt(key, nonce, aad ?? new Uint8Array(0), plaintext)
    },

    async decryptAead(
      key: Uint8Array,
      nonce: Uint8Array,
      aad: Uint8Array | undefined,
      ciphertext: Uint8Array,
    ): Promise<Uint8Array> {
      return aeadDecrypt(key, nonce, aad ?? new Uint8Array(0), ciphertext)
    },

    async exportSecret(
      publicKey: unknown,
      exporterContext: Uint8Array,
      length: number,
      info: Uint8Array,
    ): Promise<{ enc: Uint8Array; secret: Uint8Array }> {
      const { sharedSecret, enc } = kem.encap({
        recipientPublicKey: unwrapKey(publicKey),
        randomBytes: rng.randomBytes,
      })
      const { exporterSecret } = keySchedule(sharedSecret, info)
      const secret = labeledExpand(
        kdfHash,
        exporterSecret,
        'sec',
        exporterContext,
        length,
        hpkeSuiteID,
      )
      return { enc, secret }
    },

    async importSecret(
      privateKey: unknown,
      exporterContext: Uint8Array,
      kemOutput: Uint8Array,
      length: number,
      info: Uint8Array,
    ): Promise<Uint8Array> {
      const sharedSecret = kem.decap({ enc: kemOutput, recipientPrivateKey: unwrapKey(privateKey) })
      const { exporterSecret } = keySchedule(sharedSecret, info)
      return labeledExpand(kdfHash, exporterSecret, 'sec', exporterContext, length, hpkeSuiteID)
    },

    async deriveKeyPair(ikm: Uint8Array): Promise<{ privateKey: unknown; publicKey: unknown }> {
      const { privateKey, publicKey } = kem.deriveKeyPair(ikm)
      return { privateKey: wrapPrivateKey(privateKey), publicKey: wrapPublicKey(publicKey) }
    },

    async generateKeyPair(): Promise<{ privateKey: unknown; publicKey: unknown }> {
      // Preserve raw RNG keys: DeriveKeyPair applies HKDF and would change recorded sessions.
      const privateKey = rng.randomBytes(kem.secretLength)
      const publicKey = x25519.getPublicKey(privateKey)
      return { privateKey: wrapPrivateKey(privateKey), publicKey: wrapPublicKey(publicKey) }
    },

    keyLength: aeadKeySize,
    nonceLength: aeadNonceSize,
  } as Hpke
}

// ---------------------------------------------------------------------------
// CryptoProvider
// ---------------------------------------------------------------------------

export type NobleCryptoProviderOptions = {
  ciphersuites?: ReadonlyArray<CiphersuiteDescriptor>
  /** Custom random bytes function. Defaults to runtime.getRandomValues. */
  randomBytes?: (n: number) => Uint8Array
  /** Runtime providing platform primitives. Defaults to createRuntime(). */
  runtime?: Runtime
  /**
   * Signs and verifies Ed25519. Defaults to kokuin's strict noble provider, so every backend
   * accepts the same signatures and members cannot split on a non-canonical one.
   */
  crypto?: KokuinCryptoProvider
}

export function createNobleCryptoProvider(options?: NobleCryptoProviderOptions): CryptoProvider {
  const runtime = options?.runtime ?? createRuntime()
  const rng = makeRng(runtime, options?.randomBytes)
  const crypto = options?.crypto ?? nobleCrypto
  const ciphersuites = options?.ciphersuites ?? CIPHERSUITES
  return {
    async getCiphersuiteImpl(id: number): Promise<CiphersuiteImpl> {
      const config = ciphersuites.find((suite) => suite.id === id)
      if (config == null) {
        throw new Error(
          `Unsupported ciphersuite ID: ${id}. Supported IDs: ${ciphersuites.map((suite) => suite.id).join(', ')}.`,
        )
      }
      return {
        hash: makeHash(config.hash),
        kdf: makeKdf(config.kdf),
        signature: makeSignature({ scheme: config.signature, crypto, rng }),
        hpke: makeHpke(config, rng),
        rng,
        id,
      }
    },
  }
}

/** Default noble CryptoProvider using the default runtime for RNG. */
export const nobleCryptoProvider: CryptoProvider = createNobleCryptoProvider()
