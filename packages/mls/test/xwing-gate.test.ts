import { XWing } from '@hpke/hybridkem-x-wing'
import { ml_kem768_x25519 as xwing } from '@noble/post-quantum/hybrid.js'
import { getCiphersuiteImpl } from 'ts-mls'
import { expect, test } from 'vitest'

import {
  XWING_DRAFT,
  XWING_ENC_LENGTH,
  XWING_ENCAP_RANDOMNESS_LENGTH,
  XWING_HPKE_KEM_ID,
  XWING_PUBLIC_KEY_LENGTH,
  XWING_SEED_LENGTH,
  XWING_SHARED_SECRET_LENGTH,
  xwingSeedFromIKM,
} from '../src/engine/xwing-params.js'
import fixture from './fixtures/xwing-vectors.json' with { type: 'json' }

function hex(value: string): Uint8Array<ArrayBuffer> {
  return Uint8Array.from(Buffer.from(value, 'hex'))
}

const ikm = Uint8Array.from({ length: 64 }, (_, index) => index)
const randomness = Uint8Array.from({ length: 64 }, (_, index) => 255 - index)

test('xwingDraftVectors', () => {
  expect(fixture.source).toBe(`https://www.ietf.org/archive/id/${XWING_DRAFT}.txt`)
  expect(fixture.vectors).toHaveLength(3)
  for (const vector of fixture.vectors) {
    const seed = hex(vector.seed)
    const pk = hex(vector.pk)
    const ct = hex(vector.ct)
    const ss = hex(vector.ss)
    const eseed = hex(vector.eseed)
    expect(seed).toHaveLength(32)
    expect(hex(vector.sk)).toHaveLength(32)
    expect(pk).toHaveLength(1216)
    expect(ct).toHaveLength(1120)
    expect(ss).toHaveLength(32)
    expect(eseed).toHaveLength(64)
    const pair = xwing.keygen(seed)
    expect(pair.secretKey).toEqual(hex(vector.sk))
    expect(pair.publicKey).toEqual(pk)
    const encapsulated = xwing.encapsulate(pk, eseed)
    expect(encapsulated.cipherText).toEqual(ct)
    expect(encapsulated.sharedSecret).toEqual(ss)
    expect(xwing.decapsulate(ct, pair.secretKey)).toEqual(ss)
  }
})

test('xwingDerivationMatchesHPKE', async () => {
  const hpke = new XWing()
  const seed = xwingSeedFromIKM(ikm)
  const pair = xwing.keygen(seed)
  const derived = await hpke.deriveKeyPair(ikm)
  expect(new Uint8Array(await hpke.serializePublicKey(derived.publicKey))).toEqual(pair.publicKey)
  expect(new Uint8Array(await hpke.serializePrivateKey(derived.privateKey))).toEqual(seed)
})

test.each([0, 1, 32, 65, 128])('xwingDerivationAcceptsVariableIKM (%i bytes)', async (length) => {
  const input = Uint8Array.from({ length }, (_, index) => index)
  const hpke = new XWing()
  const derived = await hpke.deriveKeyPair(input)
  const seed = xwingSeedFromIKM(input)
  expect(seed).toHaveLength(32)
  expect(new Uint8Array(await hpke.serializePrivateKey(derived.privateKey))).toEqual(seed)
})

test('xwingDerivationUsesTheEntireIKM', () => {
  const changed = ikm.slice()
  changed.set([255], 63)
  expect(xwingSeedFromIKM(changed)).not.toEqual(xwingSeedFromIKM(ikm))
})

test('xwingEncapCrossProvider', async () => {
  const hpke = new XWing()
  const pair = await hpke.deriveKeyPair(ikm)
  const pk = new Uint8Array(await hpke.serializePublicKey(pair.publicKey))
  const seed = new Uint8Array(await hpke.serializePrivateKey(pair.privateKey))
  const nobleEncap = xwing.encapsulate(pk, randomness)
  const hpkeSecret = await hpke.decap({
    recipientKey: pair.privateKey,
    enc: nobleEncap.cipherText,
  })
  expect(new Uint8Array(hpkeSecret)).toEqual(nobleEncap.sharedSecret)
  const hpkeEncap = await hpke.encap({ recipientPublicKey: pair.publicKey, ekm: randomness })
  expect(xwing.decapsulate(new Uint8Array(hpkeEncap.enc), seed)).toEqual(
    new Uint8Array(hpkeEncap.sharedSecret),
  )
  expect(new Uint8Array(hpkeEncap.enc)).toEqual(nobleEncap.cipherText)
  expect(new Uint8Array(hpkeEncap.sharedSecret)).toEqual(nobleEncap.sharedSecret)
})

test('xwingSeedImportExport', async () => {
  const hpke = new XWing()
  const seed = Uint8Array.from({ length: 32 }, (_, index) => index)
  const pair = xwing.keygen(seed)
  const imported = await hpke.importKey('raw', seed.buffer, false)
  const exported = new Uint8Array(await hpke.serializePrivateKey(imported))
  expect(exported).toEqual(seed)
  const derived = await hpke.generateKeyPairDerand(exported)
  expect(new Uint8Array(await hpke.serializePublicKey(derived.publicKey))).toEqual(pair.publicKey)
})

test('xwingSizes', () => {
  const hpke = new XWing()
  const seed = xwingSeedFromIKM(ikm)
  const pair = xwing.keygen(seed)
  const encapsulated = xwing.encapsulate(pair.publicKey, randomness)
  expect(XWING_HPKE_KEM_ID).toBe(0x647a)
  expect(hpke.id).toBe(XWING_HPKE_KEM_ID)
  expect(XWING_SEED_LENGTH).toBe(32)
  expect(XWING_PUBLIC_KEY_LENGTH).toBe(1216)
  expect(XWING_ENC_LENGTH).toBe(1120)
  expect(XWING_SHARED_SECRET_LENGTH).toBe(32)
  expect(XWING_ENCAP_RANDOMNESS_LENGTH).toBe(64)
  expect(xwing.lengths.msgRand).toBe(XWING_ENCAP_RANDOMNESS_LENGTH)
  expect(seed).toHaveLength(XWING_SEED_LENGTH)
  expect(pair.publicKey).toHaveLength(XWING_PUBLIC_KEY_LENGTH)
  expect(encapsulated.cipherText).toHaveLength(XWING_ENC_LENGTH)
  expect(encapsulated.sharedSecret).toHaveLength(XWING_SHARED_SECRET_LENGTH)
})

test('stockXWingSuiteResolves', async () => {
  const suite = await getCiphersuiteImpl('MLS_256_XWING_AES256GCM_SHA512_Ed25519')
  expect(suite).toBeDefined()
})
