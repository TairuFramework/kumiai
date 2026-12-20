import { encodePublicKey } from '@kokuin/token'
import { gcm } from '@noble/ciphers/aes.js'
import { expand, extract } from '@noble/hashes/hkdf.js'
import { sha256 } from '@noble/hashes/sha2.js'
import { concatBytes } from '@noble/hashes/utils.js'
import { expect, test } from 'vitest'

import { capabilityKey } from '../src/capability.js'
import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { CIPHERSUITES, type CiphersuiteDescriptor, ED25519_SCHEME } from '../src/engine/suites.js'
import { XWING_KEM } from '../src/engine/xwing.js'
import { MLS_LEAF_KEY_ALGORITHM } from '../src/index.js'

const input = new TextEncoder().encode('fixed input')
const randomBytes = (n: number): Uint8Array => new Uint8Array(n).fill(42)

test.each([XWING_KEM])(
  'supports destructured KEM operations for ID $id',
  async ({ encap, decap, deriveKeyPair }) => {
    const recipient = await deriveKeyPair(new Uint8Array(32).fill(1))
    const { enc, sharedSecret } = await encap({
      recipientPublicKey: recipient.publicKey,
      randomBytes,
    })
    expect(await decap({ enc, recipientPrivateKey: recipient.privateKey })).toEqual(sharedSecret)
  },
)

test('seals and opens under a suite registered only in the test table', async () => {
  const testSuite: CiphersuiteDescriptor = {
    id: 0xf001,
    hash: 'SHA-256',
    kdf: 'HKDF-SHA256',
    aead: 'AES128GCM',
    kem: XWING_KEM,
    signature: ED25519_SCHEME,
  }
  const { hpke } = await createNobleCryptoProvider({
    randomBytes,
    ciphersuites: [...CIPHERSUITES, testSuite],
  }).getCiphersuiteImpl(testSuite.id)
  const recipient = await testSuite.kem.deriveKeyPair(new Uint8Array(32).fill(1))
  const publicKey = await hpke.importPublicKey(recipient.publicKey)
  const privateKey = await hpke.importPrivateKey(recipient.privateKey)
  const { enc, ct } = await hpke.seal(publicKey, input, input, input)
  expect(await hpke.open(privateKey, enc, ct, input, input)).toEqual(input)

  const suiteID = new Uint8Array([72, 80, 75, 69, 100, 122, 0, 1, 0, 1])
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
  const sharedSecret = await testSuite.kem.decap({ enc, recipientPrivateKey: recipient.privateKey })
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
    'Unsupported ciphersuite 61441; only MLS_256_XWING_AES256GCM_SHA512_Ed25519 (0xf00d) is supported',
  )
})

test('registers only the X-Wing AES256GCM SHA512 suite', () => {
  expect(CIPHERSUITES).toEqual([
    {
      id: 0xf00d,
      hash: 'SHA-512',
      kdf: 'HKDF-SHA512',
      aead: 'AES256GCM',
      kem: XWING_KEM,
      signature: ED25519_SCHEME,
    },
  ])
})

test('names one leaf key algorithm for every shipped suite', () => {
  expect(MLS_LEAF_KEY_ALGORITHM).toBe('EdDSA')
  for (const suite of CIPHERSUITES) {
    expect(suite.signature.keyAlgorithm).toBe(MLS_LEAF_KEY_ALGORITHM)
  }
})

test('refuses a confirmation key outside the leaf key policy', () => {
  const kid = encodePublicKey({ alg: 'X-Wing', publicKey: new Uint8Array(1216).fill(1) })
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
