import { nobleCrypto } from '@kokuin/crypto'
import { expect, test, vi } from 'vitest'

import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { MLS_CIPHERSUITE_ID } from '../src/engine/suites.js'
import { UnsupportedKEMKeyError, XWING_KEM } from '../src/engine/xwing.js'
import { xwingSeedFromIKM } from '../src/engine/xwing-params.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { nativeXWingCrypto } from './fixtures/native-xwing.js'

const ikm = Uint8Array.from({ length: 64 }, (_, index) => index)
const plaintext = new TextEncoder().encode('native X-Wing message')
const info = new TextEncoder().encode('native X-Wing info')
const aad = new TextEncoder().encode('native X-Wing aad')
const context = new TextEncoder().encode('native X-Wing exporter')
const fixedBytes = (length: number) => Uint8Array.from({ length }, (_, index) => index + 7)

test('native X-Wing HPKE dispatch matches noble byte for byte', async () => {
  const crypto = nativeXWingCrypto()
  const randomBytes = vi.fn(fixedBytes)
  const { hpke: native } = await createNobleCryptoProvider({
    crypto,
    randomBytes,
  }).getCiphersuiteImpl(MLS_CIPHERSUITE_ID)
  const { hpke: noble } = await createNobleCryptoProvider({
    randomBytes: fixedBytes,
  }).getCiphersuiteImpl(MLS_CIPHERSUITE_ID)
  const nativePair = await native.deriveKeyPair(ikm)
  const noblePair = await noble.deriveKeyPair(ikm)
  expect(crypto.xwingDeriveKeyPair).toHaveBeenCalledExactlyOnceWith({ seed: xwingSeedFromIKM(ikm) })
  expect(await native.exportPrivateKey(nativePair.privateKey)).toEqual(
    await noble.exportPrivateKey(noblePair.privateKey),
  )
  expect(await native.exportPublicKey(nativePair.publicKey)).toEqual(
    await noble.exportPublicKey(noblePair.publicKey),
  )
  const sealed = await native.seal(nativePair.publicKey, plaintext, info, aad)
  expect(crypto.xwingEncapsulate).toHaveBeenCalledExactlyOnceWith({
    publicKey: await native.exportPublicKey(nativePair.publicKey),
    randomness: fixedBytes(64),
  })
  expect(sealed).toEqual(await noble.seal(noblePair.publicKey, plaintext, info, aad))
  expect(await native.open(nativePair.privateKey, sealed.enc, sealed.ct, info, aad)).toEqual(
    plaintext,
  )
  expect(crypto.xwingDecapsulate).toHaveBeenCalledExactlyOnceWith({
    secretKey: await native.exportPrivateKey(nativePair.privateKey),
    enc: sealed.enc,
  })
  const exported = await native.exportSecret(nativePair.publicKey, context, 64, info)
  expect(exported).toEqual(await noble.exportSecret(noblePair.publicKey, context, 64, info))
  expect(await native.importSecret(nativePair.privateKey, context, exported.enc, 64, info)).toEqual(
    exported.secret,
  )
  expect(await noble.importSecret(noblePair.privateKey, context, exported.enc, 64, info)).toEqual(
    exported.secret,
  )
  const generated = await native.generateKeyPair()
  const nobleGenerated = await noble.generateKeyPair()
  expect(await native.exportPrivateKey(generated.privateKey)).toEqual(fixedBytes(32))
  expect(await native.exportPublicKey(generated.publicKey)).toEqual(
    await noble.exportPublicKey(nobleGenerated.publicKey),
  )
  expect(crypto.xwingDeriveKeyPair).toHaveBeenLastCalledWith({ seed: fixedBytes(32) })
  expect(crypto.xwingDeriveKeyPair).toHaveBeenCalledTimes(2)
  expect(crypto.xwingEncapsulate).toHaveBeenCalledTimes(2)
  expect(crypto.xwingDecapsulate).toHaveBeenCalledTimes(2)
  expect(randomBytes.mock.calls).toEqual([[64], [64], [32]])
})

test('a public key that shares its bytes with the secret key survives the overwrite', async () => {
  const crypto = nativeXWingCrypto()
  const seed = fixedBytes(32)
  const expected = await XWING_KEM.publicKeyFromPrivate(seed)
  const shared: Array<Uint8Array> = []
  crypto.xwingDeriveKeyPair.mockImplementation(async (params) => {
    const pair = await nativeXWingCrypto().xwingDeriveKeyPair(params)
    const publicKey = pair.publicKey.slice()
    const secretKey = publicKey.subarray(0, pair.secretKey.length)
    shared.push(secretKey)
    return { secretKey, publicKey }
  })
  await expect(XWING_KEM.publicKeyFromPrivate(seed, crypto)).resolves.toEqual(expected)
  expect(shared).toEqual([new Uint8Array(32)])
  expect(seed).toEqual(fixedBytes(32))
})

test.each(['noble', 'native'] as const)(
  '%s X-Wing rejects malformed keys before dispatch',
  async (path) => {
    const crypto = nativeXWingCrypto()
    const { hpke } = await createNobleCryptoProvider({
      crypto: path === 'native' ? crypto : nobleCrypto,
    }).getCiphersuiteImpl(MLS_CIPHERSUITE_ID)
    const publicKey = await hpke.importPublicKey(new Uint8Array(32))
    const pair = await hpke.deriveKeyPair(ikm)
    for (const [kind, operation] of [
      ['publicKey', () => hpke.seal(publicKey, plaintext, info)],
      ['enc', () => hpke.open(pair.privateKey, new Uint8Array(32), new Uint8Array(0), info)],
      ['privateKey', () => hpke.importPrivateKey(new Uint8Array(31))],
    ] as const) {
      await expect(operation()).rejects.toBeInstanceOf(UnsupportedKEMKeyError)
      await expect(operation()).rejects.toMatchObject({ code: 'UNSUPPORTED_KEM_KEY', kind })
    }
    expect(crypto.xwingEncapsulate).not.toHaveBeenCalled()
    expect(crypto.xwingDecapsulate).not.toHaveBeenCalled()
  },
)

test('native X-Wing provider creates a group and joins a member through Welcome', async () => {
  const crypto = nativeXWingCrypto()
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const { group } = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: alice,
      groupID: 'native-xwing',
      crypto,
      resolveLedgerEntries,
    }),
  )
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle(
    fixtureOptions({ now: Date.now, identity: bob, crypto }),
  )
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      crypto,
      resolveLedgerEntries,
    },
  })
  expect(joined.epoch).toBe(added.newGroup.epoch)
  expect(joined.memberCount).toBe(2)
  expect(crypto.xwingDeriveKeyPair).toHaveBeenCalled()
  expect(crypto.xwingEncapsulate).toHaveBeenCalled()
  expect(crypto.xwingDecapsulate).toHaveBeenCalled()
})
