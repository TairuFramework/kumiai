import {
  type CryptoProviderXWingDecapsulateParams,
  type CryptoProviderXWingDeriveKeyPairParams,
  type CryptoProviderXWingEncapsulateParams,
  nobleCrypto,
} from '@kokuin/crypto'
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js'
import { vi } from 'vitest'

export function nativeXWingCrypto() {
  return {
    ...nobleCrypto,
    xwingDeriveKeyPair: vi.fn(async ({ seed }: CryptoProviderXWingDeriveKeyPairParams) =>
      xwing.keygen(seed),
    ),
    xwingEncapsulate: vi.fn(
      async ({ publicKey, randomness }: CryptoProviderXWingEncapsulateParams) => {
        const { sharedSecret, cipherText } = xwing.encapsulate(publicKey, randomness)
        return { sharedSecret, enc: cipherText }
      },
    ),
    xwingDecapsulate: vi.fn(async ({ secretKey, enc }: CryptoProviderXWingDecapsulateParams) =>
      xwing.decapsulate(enc, secretKey),
    ),
  }
}
