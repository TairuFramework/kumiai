import type * as HkdfModule from '@noble/hashes/hkdf.js'
import { expand } from '@noble/hashes/hkdf.js'
import { describe, expect, test, vi } from 'vitest'

import { createNobleCryptoProvider } from '../src/engine/crypto.js'

// Observe real HKDF results without exposing engine internals or replacing cryptography.
vi.mock('@noble/hashes/hkdf.js', async (importOriginal) => {
  const actual = await importOriginal<typeof HkdfModule>()
  return { ...actual, expand: vi.fn(actual.expand) }
})

function hex(value: string): Uint8Array {
  return Uint8Array.from(Buffer.from(value, 'hex'))
}

function clampedPrivateKey(value: string): Uint8Array {
  const bytes = hex(value)
  const view = new DataView(bytes.buffer)
  view.setUint8(0, view.getUint8(0) & 248)
  view.setUint8(31, (view.getUint8(31) & 127) | 64)
  return bytes
}

// Verbatim hex from https://www.rfc-editor.org/rfc/rfc9180.txt, A.1.1 and A.2.1.
const vectors = [
  {
    suite: 1,
    exportedValues: [
      ['', '3853fe2b4035195a573ffc53856e77058e15d9ea064de3e59f4961d0095250ee'],
      ['00', '2e8f0b54673c7029649d4eb9d5e33bf1872cf76d623ff164ac185da9e88c21a5'],
      [
        '54657374436f6e74657874',
        'e9e43065102c3836401bed8c3c3c75ae46be1639869391d62c61f1ec7af54931',
      ],
    ],
    section: 'A.1.1.',
    ikmE: '7268600d403fce431561aef583ee1613527cff655c1343f29812e66706df3234',
    ikmR: '6db9df30aa07dd42ee5e8181afdb977e538f5e1fec8a06223f33f7013e525037',
    skEm: '52c4a758a802cd8b936eceea314432798d5baf2d7e9235dc084ab1b9cfa2f736',
    pkRm: '3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d',
    skRm: '4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8',
    enc: '37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431',
    info: '4f6465206f6e2061204772656369616e2055726e',
    shared_secret: 'fe0e18c9f024ce43799ae393c7e8fe8fce9d218875e8227b0187c04e7d2ea1fc',
    key: '4531685d41d65f03dc48f6b8302c05b0',
    base_nonce: '56d890e5accaaf011cff4b7d',
    exporter_secret: '45ff1c2e220db587171952c0592d5f5ebe103f1561a2614e38f2ffd47e99e3f8',
    pt: '4265617574792069732074727574682c20747275746820626561757479',
    aad: '436f756e742d30',
    ct: 'f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a',
  },
  {
    suite: 3,
    exportedValues: [
      ['', '4bbd6243b8bb54cec311fac9df81841b6fd61f56538a775e7c80a9f40160606e'],
      ['00', '8c1df14732580e5501b00f82b10a1647b40713191b7c1240ac80e2b68808ba69'],
      [
        '54657374436f6e74657874',
        '5acb09211139c43b3090489a9da433e8a30ee7188ba8b0a9a1ccf0c229283e53',
      ],
    ],
    section: 'A.2.1.',
    ikmE: '909a9b35d3dc4713a5e72a4da274b55d3d3821a37e5d099e74a647db583a904b',
    ikmR: '1ac01f181fdf9f352797655161c58b75c656a6cc2716dcb66372da835542e1df',
    skEm: 'f4ec9b33b792c372c1d2c2063507b684ef925b8c75a42dbcbf57d63ccd381600',
    pkRm: '4310ee97d88cc1f088a5576c77ab0cf5c3ac797f3d95139c6c84b5429c59662a',
    skRm: '8057991eef8f1f1af18f4a9491d16a1ce333f695d4db8e38da75975c4478e0fb',
    enc: '1afa08d3dec047a643885163f1180476fa7ddb54c6a8029ea33f95796bf2ac4a',
    info: '4f6465206f6e2061204772656369616e2055726e',
    shared_secret: '0bbe78490412b4bbea4812666f7916932b828bba79942424abb65244930d69a7',
    key: 'ad2744de8e17f4ebba575b3f5f5a8fa1f69c2a07f6e7500bc60ca6e3e3ec1c91',
    base_nonce: '5c4d98150661b848853b547f',
    exporter_secret: 'a3b010d4994890e2c6968a36f64470d3c824c8f5029942feb11e7a74b2921922',
    pt: '4265617574792069732074727574682c20747275746820626561757479',
    aad: '436f756e742d30',
    ct: '1c5250d8034ec2b784ba2cfd69dbdb8af406cfe3ff938e131f0def8c8b60b4db21993c62ce81883d2dd1b51a28',
  },
] as const

for (const vector of vectors) {
  describe(`RFC 9180 ${vector.section} mode_base`, () => {
    async function hpke() {
      const provider = createNobleCryptoProvider({ randomBytes: () => hex(vector.skEm) })
      return (await provider.getCiphersuiteImpl(vector.suite)).hpke
    }

    test('derives the shared secret and key schedule from skEm and pkRm', async () => {
      const impl = await hpke()
      vi.mocked(expand).mockClear()
      const publicKey = await impl.importPublicKey(hex(vector.pkRm))
      const sealed = await impl.seal(publicKey, hex(vector.pt), hex(vector.info), hex(vector.aad))
      const outputs = vi.mocked(expand).mock.results.map((result) => result.value)
      expect(outputs[0]).toEqual(hex(vector.shared_secret))
      expect(outputs[1]).toEqual(hex(vector.key))
      expect(outputs[2]).toEqual(hex(vector.base_nonce))
      expect(outputs[3]).toEqual(hex(vector.exporter_secret))
      expect(sealed.enc).toEqual(hex(vector.enc))
      expect(sealed.ct).toEqual(hex(vector.ct))
    })

    test('decrypts the sequence-number-0 ciphertext', async () => {
      const impl = await hpke()
      const privateKey = await impl.importPrivateKey(hex(vector.skRm))
      expect(
        await impl.open(
          privateKey,
          hex(vector.enc),
          hex(vector.ct),
          hex(vector.info),
          hex(vector.aad),
        ),
      ).toEqual(hex(vector.pt))
    })

    test('clamps imported private keys without changing input bytes', async () => {
      const impl = await hpke()
      for (const sk of [vector.skEm, vector.skRm]) {
        const input = hex(sk)
        const privateKey = await impl.importPrivateKey(input)
        expect(privateKey).toMatchObject({ raw: clampedPrivateKey(sk) })
        expect(input).toEqual(hex(sk))
        expect(await impl.exportPrivateKey(privateKey)).toEqual(clampedPrivateKey(sk))
      }
    })

    for (const [context, value] of vector.exportedValues) {
      test(`exportSecret matches the exported value for context '${context}'`, async () => {
        const impl = await hpke()
        const publicKey = await impl.importPublicKey(hex(vector.pkRm))
        const result = await impl.exportSecret(publicKey, hex(context), 32, hex(vector.info))
        expect(result.enc).toEqual(hex(vector.enc))
        expect(result.secret).toEqual(hex(value))
      })

      test(`importSecret matches the exported value for context '${context}'`, async () => {
        const impl = await hpke()
        const privateKey = await impl.importPrivateKey(hex(vector.skRm))
        expect(
          await impl.importSecret(privateKey, hex(context), hex(vector.enc), 32, hex(vector.info)),
        ).toEqual(hex(value))
      })
    }

    test('derives RFC ephemeral and recipient key pairs', async () => {
      const impl = await hpke()
      for (const [ikm, sk, pk] of [
        [vector.ikmE, vector.skEm, vector.enc],
        [vector.ikmR, vector.skRm, vector.pkRm],
      ] as const) {
        vi.mocked(expand).mockClear()
        const pair = await impl.deriveKeyPair(hex(ikm))
        expect(vi.mocked(expand).mock.results.at(0)?.value).toEqual(hex(sk))
        expect(await impl.exportPrivateKey(pair.privateKey)).toEqual(clampedPrivateKey(sk))
        expect(vi.mocked(expand).mock.results.at(0)?.value).toEqual(hex(sk))
        expect(await impl.exportPublicKey(pair.publicKey)).toEqual(hex(pk))
      }
    })
  })
}
