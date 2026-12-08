import { expect, test } from 'vitest'

import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { MLS_CIPHERSUITE_ID } from '../src/engine/suites.js'
import { XWING_ENCAP_RANDOMNESS_LENGTH, XWING_HPKE_KEM_ID } from '../src/engine/xwing-params.js'
import vector from './fixtures/xwing-hpke-vector.json' with { type: 'json' }

function hex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'))
}

async function hpke() {
  const ekm = hex(vector.ekm)
  const provider = createNobleCryptoProvider({
    randomBytes: (length: number) => {
      if (length !== XWING_ENCAP_RANDOMNESS_LENGTH) {
        throw new Error(`Unexpected randomness request of ${length} bytes`)
      }
      return ekm.slice()
    },
  })
  return (await provider.getCiphersuiteImpl(MLS_CIPHERSUITE_ID)).hpke
}

test('the vector names X-Wing with HKDF-SHA512 and AES-256-GCM', () => {
  expect(vector.kemID).toBe(XWING_HPKE_KEM_ID)
  expect(vector.kdfID).toBe(0x0003)
  expect(vector.aeadID).toBe(0x0002)
})

test('deriveKeyPair matches the known recipient keys', async () => {
  const impl = await hpke()
  const pair = await impl.deriveKeyPair(hex(vector.ikm))
  expect(await impl.exportPublicKey(pair.publicKey)).toEqual(hex(vector.pkR))
  expect(await impl.exportPrivateKey(pair.privateKey)).toEqual(hex(vector.skR))
})

test('seal with fixed randomness produces the known enc and ciphertext', async () => {
  const impl = await hpke()
  const publicKey = await impl.importPublicKey(hex(vector.pkR))
  const sealed = await impl.seal(publicKey, hex(vector.pt), hex(vector.info), hex(vector.aad))
  expect(sealed.enc).toEqual(hex(vector.enc))
  expect(sealed.ct).toEqual(hex(vector.ct))
})

test('open recovers the known plaintext', async () => {
  const impl = await hpke()
  const privateKey = await impl.importPrivateKey(hex(vector.skR))
  expect(
    await impl.open(privateKey, hex(vector.enc), hex(vector.ct), hex(vector.info), hex(vector.aad)),
  ).toEqual(hex(vector.pt))
})

test('the exporter produces the known secret on both sides', async () => {
  const impl = await hpke()
  const publicKey = await impl.importPublicKey(hex(vector.pkR))
  const context = hex(vector.exporterContext)
  const exported = await impl.exportSecret(
    publicKey,
    context,
    vector.exportedLength,
    hex(vector.info),
  )
  expect(exported.enc).toEqual(hex(vector.enc))
  expect(exported.secret).toEqual(hex(vector.exported))
  const privateKey = await impl.importPrivateKey(hex(vector.skR))
  expect(
    await impl.importSecret(
      privateKey,
      context,
      hex(vector.enc),
      vector.exportedLength,
      hex(vector.info),
    ),
  ).toEqual(hex(vector.exported))
})

test('a changed ciphertext byte fails to open', async () => {
  const impl = await hpke()
  const privateKey = await impl.importPrivateKey(hex(vector.skR))
  const ct = hex(vector.ct)
  ct[0] = (ct[0] ?? 0) ^ 1
  await expect(
    impl.open(privateKey, hex(vector.enc), ct, hex(vector.info), hex(vector.aad)),
  ).rejects.toThrow()
})
