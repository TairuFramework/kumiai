import { ed25519 } from '@noble/curves/ed25519.js'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import {
  assertHubPublicKey,
  deriveBoundTopicID,
  deriveChainID,
  deriveControllerKeyPair,
  deriveNodeID,
  deriveRendezvousKeyPair,
  hubKeyPairFromSeed,
} from '../src/index.js'

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const filled = (value: number): Uint8Array => new Uint8Array(32).fill(value)
const TAG = 'AwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwMDAwM'
const NON_CANONICAL = Uint8Array.from([0xed, ...new Array(30).fill(0xff), 0x7f])
const SMALL_ORDER = Uint8Array.from([1, ...new Array(31).fill(0)])

describe('chain identifiers', () => {
  test('refuses a mixed-order public key', () => {
    const torsion = ed25519.Point.fromBytes(new Uint8Array(32), false)
    const mixed = ed25519.Point.BASE.add(torsion)
    expect(hex(mixed.toBytes())).toBe(
      '5252cc0a7f208133b620acbd4537eba2a4123bf0a8c2e4f980c3b31bb69765ea',
    )
    expect(mixed.isSmallOrder()).toBe(false)
    expect(mixed.isTorsionFree()).toBe(false)
    expect(() => assertHubPublicKey(mixed.toBytes())).toThrow(TypeError)
  })

  test('match the pinned vectors', () => {
    const genesis = hubKeyPairFromSeed(filled(1))
    expect(hex(genesis.publicKey)).toBe(
      '8a88e3dd7409f195fd52db2d3cba5d72ca6709bf1d94121bf3748801b40f6f5c',
    )
    const chainID = deriveChainID(genesis.publicKey)
    expect(hex(chainID)).toBe('54c2b7ccc14704487ba076748e591b0933783a6b92f953ccaab13792a114f097')
    const epochKey = hubKeyPairFromSeed(filled(2))
    expect(hex(epochKey.publicKey)).toBe(
      '8139770ea87d175f56a35466c34c7ecccb8d8a91b4ee37a25df60f5b8fc9b394',
    )
    expect(hex(deriveNodeID({ chainID, publicKey: epochKey.publicKey }))).toBe(
      '0a589f8ad6af99a10011a7b423f7862eade40be9dd15a88f90656b1f707c24fd',
    )
    expect(deriveBoundTopicID({ chainID, tag: TAG })).toBe(
      'LiTQjqTW12dPAFIn-qCKZmdtAsWTVu4hKI6VeJ5-W6c',
    )
    expect(hex(deriveRendezvousKeyPair(filled(4)).publicKey)).toBe(
      '96abad9308a2d61a26dcf5028a66f45206f234e8e19841b232abbcb7f08687b4',
    )
    expect(
      hex(deriveControllerKeyPair({ secret: filled(5), genesisKey: genesis.publicKey }).publicKey),
    ).toBe('54a600b162a598707032c62d231a95f7b2d3409d72ea17e521c35c4e2a36bc19')
  })

  test('derived pairs sign under their public key', () => {
    const pair = deriveRendezvousKeyPair(filled(4))
    const message = fromUTF('m')
    expect(
      ed25519.verify(ed25519.sign(message, pair.secretKey), message, pair.publicKey, {
        zip215: false,
      }),
    ).toBe(true)
  })

  test.each([
    { name: 'plain array', value: new Array(32).fill(256) },
    { name: 'array-like object', value: { length: 32 } },
    { name: 'Uint16Array', value: new Uint16Array(32).fill(256) },
    { name: 'DataView', value: new DataView(new ArrayBuffer(32)) },
    { name: 'ArrayBuffer', value: new ArrayBuffer(32) },
    { name: 'string', value: 'a'.repeat(32) },
    { name: 'null', value: null },
    { name: 'undefined', value: undefined },
  ])('refuses $name at every byte input', ({ value }) => {
    const invalid = value as unknown as Uint8Array
    const publicKey = hubKeyPairFromSeed(filled(1)).publicKey
    const chainID = deriveChainID(publicKey)

    expect(() => assertHubPublicKey(invalid)).toThrow(TypeError)
    expect(() => hubKeyPairFromSeed(invalid)).toThrow(TypeError)
    expect(() => deriveChainID(invalid)).toThrow(TypeError)
    expect(() => deriveNodeID({ chainID: invalid, publicKey })).toThrow(TypeError)
    expect(() => deriveNodeID({ chainID, publicKey: invalid })).toThrow(TypeError)
    expect(() => deriveBoundTopicID({ chainID: invalid, tag: TAG })).toThrow(TypeError)
    expect(() => deriveRendezvousKeyPair(invalid)).toThrow(TypeError)
    expect(() => deriveControllerKeyPair({ secret: invalid, genesisKey: publicKey })).toThrow(
      TypeError,
    )
    expect(() => deriveControllerKeyPair({ secret: filled(5), genesisKey: invalid })).toThrow(
      TypeError,
    )
  })

  test('refuse malformed inputs', () => {
    const chainID = deriveChainID(hubKeyPairFromSeed(filled(1)).publicKey)
    expect(() => deriveChainID(new Uint8Array(31))).toThrow(TypeError)
    expect(() =>
      deriveNodeID({
        chainID: new Uint8Array(31),
        publicKey: hubKeyPairFromSeed(filled(2)).publicKey,
      }),
    ).toThrow(TypeError)
    for (const tag of [`${TAG}=`, TAG.slice(1), `${TAG.slice(0, 42)}+`, `${TAG.slice(0, 42)}N`]) {
      expect(() => deriveBoundTopicID({ chainID, tag })).toThrow(TypeError)
    }
    expect(() => deriveRendezvousKeyPair(new Uint8Array(31))).toThrow(TypeError)
    expect(() =>
      deriveControllerKeyPair({
        secret: new Uint8Array(31),
        genesisKey: hubKeyPairFromSeed(filled(1)).publicKey,
      }),
    ).toThrow(TypeError)
    expect(() => hubKeyPairFromSeed(new Uint8Array(33))).toThrow(TypeError)
  })

  test('assertHubPublicKey refuses non-canonical and small-order keys', () => {
    expect(() => assertHubPublicKey(NON_CANONICAL)).toThrow(TypeError)
    expect(() => assertHubPublicKey(SMALL_ORDER)).toThrow(TypeError)
    expect(() => deriveChainID(NON_CANONICAL)).toThrow(TypeError)
    expect(() => assertHubPublicKey(hubKeyPairFromSeed(filled(2)).publicKey)).not.toThrow()
  })
})
