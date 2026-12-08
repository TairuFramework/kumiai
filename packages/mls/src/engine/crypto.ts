import { type CryptoProvider as KokuinCryptoProvider, nobleCrypto } from '@kokuin/crypto'
import { gcm } from '@noble/ciphers/aes.js'
import { chacha20poly1305 } from '@noble/ciphers/chacha.js'
import { ed25519 } from '@noble/curves/ed25519.js'
import { expand as hkdfExpand, extract as hkdfExtract } from '@noble/hashes/hkdf.js'
import { hmac } from '@noble/hashes/hmac.js'
import { sha256, sha384, sha512 } from '@noble/hashes/sha2.js'
import { concatBytes, constantTimeEqual } from '@sozai/bytes'
import { createRuntime, type Runtime } from '@sozai/runtime'
import type { CiphersuiteImpl, CryptoProvider, Hash, Hpke, Kdf, Rng, Signature } from 'ts-mls'

import { UnsupportedCiphersuiteError } from '../errors.js'
import { type HashFn, i2osp, labeledExpand, labeledExtract } from './hpke-primitives.js'
import {
  CIPHERSUITES,
  type CiphersuiteDescriptor,
  type SignatureSchemeDescriptor,
} from './suites.js'
import { UnsupportedKEMKeyError } from './xwing.js'

function getHashFn(name: string): { hash: HashFn; size: number } {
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

type AEADCipher = (
  key: Uint8Array,
  nonce: Uint8Array,
  aad: Uint8Array,
) => {
  encrypt: (plaintext: Uint8Array) => Uint8Array
  decrypt: (ciphertext: Uint8Array) => Uint8Array
}

type NobleKey = { raw: Uint8Array; type: string }

type AeadEncryptParams = {
  key: Uint8Array
  nonce: Uint8Array
  aad: Uint8Array
  plaintext: Uint8Array
}

type AeadDecryptParams = {
  key: Uint8Array
  nonce: Uint8Array
  aad: Uint8Array
  ciphertext: Uint8Array
}

function makeHpke(hpkeAlg: CiphersuiteDescriptor, rng: Rng, crypto: KokuinCryptoProvider): Hpke {
  const { kem } = hpkeAlg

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

  const kdfID =
    hpkeAlg.kdf === 'HKDF-SHA256' ? 0x0001 : hpkeAlg.kdf === 'HKDF-SHA384' ? 0x0002 : 0x0003
  const aeadID =
    hpkeAlg.aead === 'AES128GCM' ? 0x0001 : hpkeAlg.aead === 'AES256GCM' ? 0x0002 : 0x0003
  const hpkeSuiteID = concatBytes([
    new TextEncoder().encode('HPKE'),
    i2osp(kem.id, 2),
    i2osp(kdfID, 2),
    i2osp(aeadID, 2),
  ])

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

  function keySchedule(
    sharedSecret: Uint8Array,
    info: Uint8Array,
  ): { key: Uint8Array; baseNonce: Uint8Array; exporterSecret: Uint8Array } {
    const mode = 0
    const pskIDHash = labeledExtract({
      hash: kdfHash,
      salt: new Uint8Array(0),
      label: 'psk_id_hash',
      ikm: new Uint8Array(0),
      suiteID: hpkeSuiteID,
    })
    const infoHash = labeledExtract({
      hash: kdfHash,
      salt: new Uint8Array(0),
      label: 'info_hash',
      ikm: info,
      suiteID: hpkeSuiteID,
    })
    const ksContext = concatBytes([new Uint8Array([mode]), pskIDHash, infoHash])

    const secret = labeledExtract({
      hash: kdfHash,
      salt: sharedSecret,
      label: 'secret',
      ikm: new Uint8Array(0),
      suiteID: hpkeSuiteID,
    })
    const key = labeledExpand({
      hash: kdfHash,
      prk: secret,
      label: 'key',
      info: ksContext,
      len: aeadKeySize,
      suiteID: hpkeSuiteID,
    })
    const baseNonce = labeledExpand({
      hash: kdfHash,
      prk: secret,
      label: 'base_nonce',
      info: ksContext,
      len: aeadNonceSize,
      suiteID: hpkeSuiteID,
    })
    const exporterSecret = labeledExpand({
      hash: kdfHash,
      prk: secret,
      label: 'exp',
      info: ksContext,
      len: kdfHash.outputLen,
      suiteID: hpkeSuiteID,
    })
    return { key, baseNonce, exporterSecret }
  }

  function aeadEncrypt({ key, nonce, aad, plaintext }: AeadEncryptParams): Uint8Array {
    const cipher = createAEADCipher(key, nonce, aad)
    return cipher.encrypt(plaintext)
  }

  function aeadDecrypt({ key, nonce, aad, ciphertext }: AeadDecryptParams): Uint8Array {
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
      const { sharedSecret, enc } = await kem.encap({
        recipientPublicKey: unwrapKey(publicKey),
        randomBytes: rng.randomBytes,
        crypto,
      })
      const { key, baseNonce } = keySchedule(sharedSecret, info)
      const ct = aeadEncrypt({ key, nonce: baseNonce, aad: aad ?? new Uint8Array(0), plaintext })
      return { ct, enc }
    },

    async open(
      privateKey: unknown,
      kemOutput: Uint8Array,
      ciphertext: Uint8Array,
      info: Uint8Array,
      aad?: Uint8Array,
    ): Promise<Uint8Array> {
      const sharedSecret = await kem.decap({
        enc: kemOutput,
        recipientPrivateKey: unwrapKey(privateKey),
        crypto,
      })
      const { key, baseNonce } = keySchedule(sharedSecret, info)
      return aeadDecrypt({ key, nonce: baseNonce, aad: aad ?? new Uint8Array(0), ciphertext })
    },

    async importPrivateKey(k: Uint8Array): Promise<unknown> {
      if (k.length !== kem.privateKeyLength) {
        throw new UnsupportedKEMKeyError({
          kind: 'privateKey',
          expectedLength: kem.privateKeyLength,
          actualLength: k.length,
        })
      }
      return wrapPrivateKey(k.slice())
    },

    async importPublicKey(k: Uint8Array): Promise<unknown> {
      return wrapPublicKey(k)
    },

    async exportPublicKey(k: unknown): Promise<Uint8Array> {
      return unwrapKey(k)
    },

    async exportPrivateKey(k: unknown): Promise<Uint8Array> {
      const raw = unwrapKey(k)
      if (raw.length !== kem.privateKeyLength) {
        throw new UnsupportedKEMKeyError({
          kind: 'privateKey',
          expectedLength: kem.privateKeyLength,
          actualLength: raw.length,
        })
      }
      return raw.slice()
    },

    async encryptAead(
      key: Uint8Array,
      nonce: Uint8Array,
      aad: Uint8Array | undefined,
      plaintext: Uint8Array,
    ): Promise<Uint8Array> {
      return aeadEncrypt({ key, nonce, aad: aad ?? new Uint8Array(0), plaintext })
    },

    async decryptAead(
      key: Uint8Array,
      nonce: Uint8Array,
      aad: Uint8Array | undefined,
      ciphertext: Uint8Array,
    ): Promise<Uint8Array> {
      return aeadDecrypt({ key, nonce, aad: aad ?? new Uint8Array(0), ciphertext })
    },

    async exportSecret(
      publicKey: unknown,
      exporterContext: Uint8Array,
      length: number,
      info: Uint8Array,
    ): Promise<{ enc: Uint8Array; secret: Uint8Array }> {
      const { sharedSecret, enc } = await kem.encap({
        recipientPublicKey: unwrapKey(publicKey),
        randomBytes: rng.randomBytes,
        crypto,
      })
      const { exporterSecret } = keySchedule(sharedSecret, info)
      const secret = labeledExpand({
        hash: kdfHash,
        prk: exporterSecret,
        label: 'sec',
        info: exporterContext,
        len: length,
        suiteID: hpkeSuiteID,
      })
      return { enc, secret }
    },

    async importSecret(
      privateKey: unknown,
      exporterContext: Uint8Array,
      kemOutput: Uint8Array,
      length: number,
      info: Uint8Array,
    ): Promise<Uint8Array> {
      const sharedSecret = await kem.decap({
        enc: kemOutput,
        recipientPrivateKey: unwrapKey(privateKey),
        crypto,
      })
      const { exporterSecret } = keySchedule(sharedSecret, info)
      return labeledExpand({
        hash: kdfHash,
        prk: exporterSecret,
        label: 'sec',
        info: exporterContext,
        len: length,
        suiteID: hpkeSuiteID,
      })
    },

    async deriveKeyPair(ikm: Uint8Array): Promise<{ privateKey: unknown; publicKey: unknown }> {
      const { privateKey, publicKey } = await kem.deriveKeyPair(ikm, crypto)
      return { privateKey: wrapPrivateKey(privateKey), publicKey: wrapPublicKey(publicKey) }
    },

    async generateKeyPair(): Promise<{ privateKey: unknown; publicKey: unknown }> {
      const privateKey = rng.randomBytes(kem.privateKeyLength)
      const publicKey = await kem.publicKeyFromPrivate(privateKey, crypto)
      return { privateKey: wrapPrivateKey(privateKey), publicKey: wrapPublicKey(publicKey) }
    },
    keyLength: aeadKeySize,
    nonceLength: aeadNonceSize,
  } as Hpke
}

export type NobleCryptoProviderOptions = {
  ciphersuites?: ReadonlyArray<CiphersuiteDescriptor>
  randomBytes?: (n: number) => Uint8Array
  runtime?: Runtime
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
        throw new UnsupportedCiphersuiteError({ ciphersuite: id })
      }
      return {
        hash: makeHash(config.hash),
        kdf: makeKdf(config.kdf),
        signature: makeSignature({ scheme: config.signature, crypto, rng }),
        hpke: makeHpke(config, rng, crypto),
        rng,
        id,
      }
    },
  }
}

export const nobleCryptoProvider: CryptoProvider = createNobleCryptoProvider()
