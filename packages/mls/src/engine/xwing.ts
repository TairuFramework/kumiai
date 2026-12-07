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
  publicKeyFromPrivate(privateKey) {
    checkKeyLength({ key: privateKey, kind: 'privateKey', expectedLength: XWING_SEED_LENGTH })
    return xwing.keygen(privateKey).publicKey
  },
  encap({ recipientPublicKey, randomBytes }) {
    checkKeyLength({
      key: recipientPublicKey,
      kind: 'publicKey',
      expectedLength: XWING_PUBLIC_KEY_LENGTH,
    })
    const { sharedSecret, cipherText } = xwing.encapsulate(
      recipientPublicKey,
      randomBytes(XWING_ENCAP_RANDOMNESS_LENGTH),
    )
    return { sharedSecret, enc: cipherText }
  },
  decap({ enc, recipientPrivateKey }) {
    checkKeyLength({ key: enc, kind: 'enc', expectedLength: XWING_ENC_LENGTH })
    checkKeyLength({
      key: recipientPrivateKey,
      kind: 'privateKey',
      expectedLength: XWING_SEED_LENGTH,
    })
    return xwing.decapsulate(enc, recipientPrivateKey)
  },
  deriveKeyPair(ikm) {
    const { secretKey, publicKey } = xwing.keygen(xwingSeedFromIKM(ikm))
    return { privateKey: secretKey, publicKey }
  },
}
