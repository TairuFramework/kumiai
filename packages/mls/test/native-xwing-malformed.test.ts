import { nobleCrypto } from '@kokuin/crypto'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { expect, test } from 'vitest'

import { XWING_KEM } from '../src/engine/xwing.js'

const MLKEM_MODULUS = 3329
const POINT_LENGTH = 32
const providers = { noble: nobleCrypto, native: createNapiCrypto() }
const names = ['noble', 'native'] as const
type ProviderName = (typeof names)[number]

const fixedBytes = (length: number) => Uint8Array.from({ length }, (_, index) => index + 7)
const pair = await XWING_KEM.deriveKeyPair(fixedBytes(32))
const { enc } = await XWING_KEM.encap({
  recipientPublicKey: pair.publicKey,
  randomBytes: fixedBytes,
})

const encap = (name: ProviderName, recipientPublicKey: Uint8Array) =>
  XWING_KEM.encap({ recipientPublicKey, randomBytes: fixedBytes, crypto: providers[name] })
const decap = (name: ProviderName, malformed: Uint8Array) =>
  XWING_KEM.decap({
    enc: malformed,
    recipientPrivateKey: pair.privateKey,
    crypto: providers[name],
  })

function withCoefficient(index: number, value: number): Uint8Array {
  const key = pair.publicKey.slice()
  const start = Math.floor(index / 2) * 3
  const [first = 0, middle = 0, last = 0] = key.subarray(start, start + 3)
  const bytes =
    index % 2 === 0
      ? [value & 0xff, (middle & 0xf0) | (value >> 8), last]
      : [first, (middle & 0x0f) | ((value & 0x0f) << 4), value >> 4]
  key.set(bytes, start)
  return key
}

function withPoint(source: Uint8Array, point: string): Uint8Array {
  const result = source.slice()
  result.set(Buffer.from(point, 'hex'), source.length - POINT_LENGTH)
  return result
}

function withFlippedBit(source: Uint8Array, index: number, bit: number): Uint8Array {
  const result = source.slice()
  result[index] = (source[index] ?? 0) ^ bit
  return result
}

const LOW_ORDER_POINTS = [
  ['0', '00'.repeat(32)],
  ['1', `01${'00'.repeat(31)}`],
  ['p - 1', `ec${'ff'.repeat(30)}7f`],
  ['p', `ed${'ff'.repeat(30)}7f`],
  ['p + 1', `ee${'ff'.repeat(30)}7f`],
  ['of order 8', 'e0eb7a7c3b41b8ae1656e3faf19fc46ada098deb9c32b1fd866205165f49b800'],
  ['of order 8 (second)', '5f9c95bca3508c24b1d0b1559c83ef5b04445cc4581c8e86d8224eddd09f1157'],
] as const

test.each(names)('%s rejects a public key with an unreduced coefficient', async (name) => {
  for (const index of [0, 1, 767]) {
    await expect(encap(name, withCoefficient(index, MLKEM_MODULUS - 1))).resolves.toBeDefined()
    for (const value of [MLKEM_MODULUS, 0xfff])
      await expect(encap(name, withCoefficient(index, value))).rejects.toThrow()
  }
})

test.each(
  names.flatMap((name) => LOW_ORDER_POINTS.map(([label, point]) => ({ name, label, point }))),
)(
  '$name rejects a public key and an encapsulation with the low-order point $label',
  async ({ name, point }) => {
    await expect(encap(name, withPoint(pair.publicKey, point))).rejects.toThrow()
    await expect(decap(name, withPoint(enc, point))).rejects.toThrow()
  },
)

test('noble and native derive the same secret from an altered key or encapsulation', async () => {
  const alteredKey = withFlippedBit(pair.publicKey, pair.publicKey.length - 1, 0x80)
  expect(await encap('native', alteredKey)).toEqual(await encap('noble', alteredKey))
  const valid = await decap('noble', enc)
  for (const altered of [withFlippedBit(enc, 0, 1), withFlippedBit(enc, enc.length - 1, 0x80)]) {
    const secret = await decap('noble', altered)
    expect(secret).not.toEqual(valid)
    expect(await decap('native', altered)).toEqual(secret)
  }
})
