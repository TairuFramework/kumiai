import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js'

import type { KEMDescriptor } from './suites.js'
import {
  XWING_ENC_LENGTH,
  XWING_ENCAP_RANDOMNESS_LENGTH,
  XWING_HPKE_KEM_ID,
  XWING_PUBLIC_KEY_LENGTH,
  XWING_SEED_LENGTH,
  XWING_SHARED_SECRET_LENGTH,
  xwingSeedFromIKM,
} from './xwing-params.js'

export type KEMKeyKind = 'publicKey' | 'enc' | 'privateKey'
export type UnsupportedKEMKeyErrorParams = {
  kind: KEMKeyKind
  expectedLength: number
  actualLength: number
}

export class UnsupportedKEMKeyError extends Error {
  #kind: KEMKeyKind

  constructor({ kind, expectedLength, actualLength }: UnsupportedKEMKeyErrorParams) {
    super(`Unsupported KEM ${kind} length: expected ${expectedLength}, got ${actualLength}`)
    this.name = 'UnsupportedKEMKeyError'
    this.#kind = kind
  }

  get code(): 'UNSUPPORTED_KEM_KEY' {
    return 'UNSUPPORTED_KEM_KEY'
  }

  get kind(): KEMKeyKind {
    return this.#kind
  }
}

type CheckKeyLengthParams = {
  key: Uint8Array
  kind: KEMKeyKind
  expectedLength: number
}

function checkKeyLength({ key, kind, expectedLength }: CheckKeyLengthParams): void {
  if (key.length !== expectedLength) {
    throw new UnsupportedKEMKeyError({ kind, expectedLength, actualLength: key.length })
  }
}

export const XWING_KEM: KEMDescriptor = {
  name: 'X-Wing',
  id: XWING_HPKE_KEM_ID,
  publicKeyLength: XWING_PUBLIC_KEY_LENGTH,
  encLength: XWING_ENC_LENGTH,
  secretLength: XWING_SHARED_SECRET_LENGTH,
  privateKeyLength: XWING_SEED_LENGTH,
  async publicKeyFromPrivate(privateKey, crypto) {
    checkKeyLength({ key: privateKey, kind: 'privateKey', expectedLength: XWING_SEED_LENGTH })
    const { secretKey, publicKey } =
      crypto?.xwingDeriveKeyPair == null
        ? xwing.keygen(privateKey)
        : await crypto.xwingDeriveKeyPair({ seed: privateKey })
    const result = publicKey.slice()
    if (secretKey.buffer !== privateKey.buffer) secretKey.fill(0)
    return result
  },
  async encap({ recipientPublicKey, randomBytes, crypto }) {
    checkKeyLength({
      key: recipientPublicKey,
      kind: 'publicKey',
      expectedLength: XWING_PUBLIC_KEY_LENGTH,
    })
    const randomness = randomBytes(XWING_ENCAP_RANDOMNESS_LENGTH)
    if (crypto?.xwingEncapsulate != null) {
      return crypto.xwingEncapsulate({ publicKey: recipientPublicKey, randomness })
    }
    const { sharedSecret, cipherText } = xwing.encapsulate(recipientPublicKey, randomness)
    return { sharedSecret, enc: cipherText }
  },
  async decap({ enc, recipientPrivateKey, crypto }) {
    checkKeyLength({ key: enc, kind: 'enc', expectedLength: XWING_ENC_LENGTH })
    checkKeyLength({
      key: recipientPrivateKey,
      kind: 'privateKey',
      expectedLength: XWING_SEED_LENGTH,
    })
    if (crypto?.xwingDecapsulate != null) {
      return crypto.xwingDecapsulate({ secretKey: recipientPrivateKey, enc })
    }
    return xwing.decapsulate(enc, recipientPrivateKey)
  },
  async deriveKeyPair(ikm, crypto) {
    const seed = xwingSeedFromIKM(ikm)
    if (crypto?.xwingDeriveKeyPair != null) {
      return crypto
        .xwingDeriveKeyPair({ seed })
        .then(({ secretKey, publicKey }) => ({ privateKey: secretKey, publicKey }))
    }
    const { secretKey, publicKey } = xwing.keygen(seed)
    return { privateKey: secretKey, publicKey }
  },
}
