import { encodeKey } from '@kokuin/controller'
import { gcm } from '@noble/ciphers/aes.js'
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { expect, test } from 'vitest'

import { capabilityKey } from '../src/capability.js'
import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import {
  CIPHERSUITES,
  type CiphersuiteDescriptor,
  createDHKEMX25519,
  DHKEM_X25519_HKDF_SHA256,
  ED25519_SCHEME,
} from '../src/engine/suites.js'
import { MLS_LEAF_KEY_ALGORITHM } from '../src/index.js'

const input = new TextEncoder().encode('fixed input')
const randomBytes = (n: number): Uint8Array => new Uint8Array(n).fill(42)

test.each([DHKEM_X25519_HKDF_SHA256, createDHKEMX25519({ id: 0xfff0 })])(
  'supports destructured KEM operations for ID $id',
  ({ encap, decap, deriveKeyPair }) => {
    const recipient = deriveKeyPair(new Uint8Array(32).fill(1))
    const { enc, sharedSecret } = encap({ recipientPublicKey: recipient.publicKey, randomBytes })
    expect(decap({ enc, recipientPrivateKey: recipient.privateKey })).toEqual(sharedSecret)
  },
)

test('seals and opens under a suite registered only in the test table', async () => {
  const testSuite: CiphersuiteDescriptor = {
    id: 0xf001,
    hash: 'SHA-256',
    kdf: 'HKDF-SHA256',
    aead: 'AES128GCM',
    kem: createDHKEMX25519({ id: 0xfff0 }),
    signature: ED25519_SCHEME,
  }
  const { hpke } = await createNobleCryptoProvider({
    randomBytes,
    ciphersuites: [...CIPHERSUITES, testSuite],
  }).getCiphersuiteImpl(testSuite.id)
  const recipient = testSuite.kem.deriveKeyPair(new Uint8Array(32).fill(1))
  const publicKey = await hpke.importPublicKey(recipient.publicKey)
  const privateKey = await hpke.importPrivateKey(recipient.privateKey)
  const { enc, ct } = await hpke.seal(publicKey, input, input, input)
  expect(await hpke.open(privateKey, enc, ct, input, input)).toEqual(input)

  const suiteID = new Uint8Array([72, 80, 75, 69, 255, 240, 0, 1, 0, 1])
  const prefix = new TextEncoder().encode('HPKE-v1')
  const label = (value: string): Uint8Array => new TextEncoder().encode(value)
  type LabeledExtractParams = {
    salt: Uint8Array
    name: string
    ikm: Uint8Array
  }

  const labeledExtract = ({ salt, name, ikm }: LabeledExtractParams): Uint8Array =>
    extract(sha256, concatBytes(prefix, suiteID, label(name), ikm), salt)
  const empty = new Uint8Array(0)
  const context = concatBytes(
    new Uint8Array([0]),
    labeledExtract({ salt: empty, name: 'psk_id_hash', ikm: empty }),
    labeledExtract({ salt: empty, name: 'info_hash', ikm: input }),
  )
  const sharedSecret = testSuite.kem.decap({ enc, recipientPrivateKey: recipient.privateKey })
  const secret = labeledExtract({ salt: sharedSecret, name: 'secret', ikm: empty })
  const labeledExpand = (name: string, length: number): Uint8Array =>
    expand(
      sha256,
      secret,
      concatBytes(new Uint8Array([0, length]), prefix, suiteID, label(name), context),
      length,
    )
  expect(ct).toEqual(
    gcm(labeledExpand('key', 16), labeledExpand('base_nonce', 12), input).encrypt(input),
  )
  await expect(createNobleCryptoProvider().getCiphersuiteImpl(testSuite.id)).rejects.toThrow(
    /^Unsupported ciphersuite ID: 61441\./,
  )
})

test('matches fixed ciphertexts for the shipped suites', async () => {
  const vectors = [
    { id: 1, ct: '7b37e4360a0a7b0e510e7a482db914e1f678e288ae94652c4cec0b' },
    { id: 3, ct: '871c008507956d6f6eee2bf751ef75ed7c233005ef6697d770953b' },
  ]
  for (const { id, ct } of vectors) {
    const { hpke } = await createNobleCryptoProvider({ randomBytes }).getCiphersuiteImpl(id)
    const recipient = await hpke.deriveKeyPair(new Uint8Array(32).fill(1))
    const sealed = await hpke.seal(recipient.publicKey, input, input, input)
    expect(Buffer.from(sealed.enc).toString('hex')).toBe(
      '07aaff3e9fc167275544f4c3a6a17cd837f2ec6e78cd8a57b1e3dfb3cc035a76',
    )
    expect(Buffer.from(sealed.ct).toString('hex')).toBe(ct)
  }
})

test('names one leaf key algorithm for every shipped suite', () => {
  expect(MLS_LEAF_KEY_ALGORITHM).toBe('EdDSA')
  for (const suite of CIPHERSUITES) {
    expect(suite.signature.keyAlgorithm).toBe(MLS_LEAF_KEY_ALGORITHM)
  }
})

test('refuses a confirmation key outside the leaf key policy', () => {
  const kid = encodeKey({ alg: 'X25519', publicKey: new Uint8Array(32).fill(1) })
  expect(() =>
    capabilityKey({
      iss: 'issuer',
      sub: 'subject',
      aud: 'audience',
      act: 'authenticate',
      res: 'kumiai/mls-leaf',
      cnf: { kid },
    }),
  ).toThrow('Invalid capability confirmation key')
})
