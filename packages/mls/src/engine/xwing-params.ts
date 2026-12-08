import { shake256 } from '@noble/hashes/sha3.js'

export const XWING_DRAFT = 'draft-connolly-cfrg-xwing-kem-10'
export const XWING_HPKE_KEM_ID = 0x647a
export const XWING_SEED_LENGTH = 32
export const XWING_PUBLIC_KEY_LENGTH = 1216
export const XWING_ENC_LENGTH = 1120
export const XWING_SHARED_SECRET_LENGTH = 32
export const XWING_ENCAP_RANDOMNESS_LENGTH = 64

export function xwingSeedFromIKM(ikm: Uint8Array): Uint8Array {
  return shake256(ikm, { dkLen: XWING_SEED_LENGTH })
}
