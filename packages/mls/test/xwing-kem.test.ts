import { Aes256Gcm, CipherSuite, HkdfSha512 } from '@hpke/core'
import { XWing } from '@hpke/hybridkem-x-wing'
import { expect, test } from 'vitest'

import type { NobleCryptoProviderOptions } from '../src/engine/crypto.js'
import { createNobleCryptoProvider } from '../src/engine/crypto.js'
import { MLS_CIPHERSUITE_ID } from '../src/engine/suites.js'
import { UnsupportedKEMKeyError } from '../src/engine/xwing.js'
import { xwingSeedFromIKM } from '../src/engine/xwing-params.js'

const input = Uint8Array.from({ length: 64 }, (_, index) => index)
const plaintext = new TextEncoder().encode('X-Wing message')
const info = new TextEncoder().encode('X-Wing info')
const aad = new TextEncoder().encode('X-Wing aad')
const context = new TextEncoder().encode('X-Wing exporter')

async function hpke(randomBytes?: NobleCryptoProviderOptions['randomBytes']) {
  const provider = createNobleCryptoProvider({ randomBytes })
  return (await provider.getCiphersuiteImpl(MLS_CIPHERSUITE_ID)).hpke
}

function stock() {
  return new CipherSuite({ kem: new XWing(), kdf: new HkdfSha512(), aead: new Aes256Gcm() })
}

test('xwingHPKESealOpenAgainstStock', async () => {
  const impl = await hpke()
  const suite = stock()
  const recipient = await impl.deriveKeyPair(input)
  const stockRecipient = await suite.kem.deriveKeyPair(input)
  const sealed = await impl.seal(recipient.publicKey, plaintext, info, aad)
  const receiver = await suite.createRecipientContext({
    recipientKey: stockRecipient.privateKey,
    enc: sealed.enc,
    info,
  })
  expect(new Uint8Array(await receiver.open(sealed.ct, aad))).toEqual(plaintext)
  const sender = await suite.createSenderContext({
    recipientPublicKey: stockRecipient.publicKey,
    info,
  })
  const ct = new Uint8Array(await sender.seal(plaintext, aad))
  expect(await impl.open(recipient.privateKey, new Uint8Array(sender.enc), ct, info, aad)).toEqual(
    plaintext,
  )
})

test('xwingHPKEExporterAgainstStock', async () => {
  const impl = await hpke()
  const suite = stock()
  const recipient = await impl.deriveKeyPair(input)
  const stockRecipient = await suite.kem.deriveKeyPair(input)
  const exported = await impl.exportSecret(recipient.publicKey, context, 64, info)
  const receiver = await suite.createRecipientContext({
    recipientKey: stockRecipient.privateKey,
    enc: exported.enc,
    info,
  })
  expect(exported.secret).toEqual(new Uint8Array(await receiver.export(context, 64)))
  expect(await impl.importSecret(recipient.privateKey, context, exported.enc, 64, info)).toEqual(
    exported.secret,
  )
  const sender = await suite.createSenderContext({
    recipientPublicKey: stockRecipient.publicKey,
    info,
  })
  expect(
    await impl.importSecret(recipient.privateKey, context, new Uint8Array(sender.enc), 64, info),
  ).toEqual(new Uint8Array(await sender.export(context, 64)))
})

test('xwingDeriveKeyPairFrom64ByteNodeSecret', async () => {
  const impl = await hpke()
  const suite = stock()
  const pair = await impl.deriveKeyPair(input)
  const expected = await suite.kem.deriveKeyPair(input)
  expect(await impl.exportPublicKey(pair.publicKey)).toEqual(
    new Uint8Array(await suite.kem.serializePublicKey(expected.publicKey)),
  )
  const seed = await impl.exportPrivateKey(pair.privateKey)
  expect(seed).toHaveLength(32)
  expect(seed).toEqual(xwingSeedFromIKM(input))
})

test('xwingGenerateImportExportRoundTrip', async () => {
  const reads: Array<number> = []
  const impl = await hpke((length) => {
    reads.push(length)
    return new Uint8Array(length).fill(255)
  })
  const pair = await impl.generateKeyPair()
  expect(reads).toEqual([32])
  const seed = await impl.exportPrivateKey(pair.privateKey)
  expect(seed).toEqual(new Uint8Array(32).fill(255))
  const imported = await impl.importPrivateKey(seed)
  expect(await impl.exportPrivateKey(imported)).toEqual(seed)
  seed.fill(0)
  const exported = await impl.exportPrivateKey(imported)
  expect(exported).toEqual(new Uint8Array(32).fill(255))
  exported.fill(0)
  expect(await impl.exportPrivateKey(imported)).toEqual(new Uint8Array(32).fill(255))
  expect(await impl.exportPublicKey(pair.publicKey)).toHaveLength(1216)
  const sealed = await impl.seal(pair.publicKey, plaintext, info, aad)
  expect(sealed.enc).toHaveLength(1120)
  expect(await impl.open(imported, sealed.enc, sealed.ct, info, aad)).toEqual(plaintext)
})

test('xwingEncapUsesInjectedRandomness', async () => {
  const reads: Array<number> = []
  const randomBytes = (length: number) => {
    reads.push(length)
    return new Uint8Array(length).fill(42)
  }
  const first = await hpke(randomBytes)
  const second = await hpke(randomBytes)
  const pair = await first.deriveKeyPair(input)
  expect((await first.seal(pair.publicKey, plaintext, info, aad)).enc).toEqual(
    (await second.seal(pair.publicKey, plaintext, info, aad)).enc,
  )
  expect(reads).toEqual([64, 64])
  const runtime = await hpke()
  expect((await runtime.seal(pair.publicKey, plaintext, info, aad)).enc).not.toEqual(
    (await runtime.seal(pair.publicKey, plaintext, info, aad)).enc,
  )
})

test('xwingRejectsWrongLengths', async () => {
  const impl = await hpke()
  const pair = await impl.deriveKeyPair(input)
  const wrongPublicKey = await impl.importPublicKey(new Uint8Array(32))
  for (const [kind, operation] of [
    ['publicKey', () => impl.seal(wrongPublicKey, plaintext, info, aad)],
    ['enc', () => impl.open(pair.privateKey, new Uint8Array(32), new Uint8Array(0), info, aad)],
    ['privateKey', () => impl.importPrivateKey(new Uint8Array(31))],
  ] as const) {
    await expect(operation()).rejects.toBeInstanceOf(UnsupportedKEMKeyError)
    await expect(operation()).rejects.toMatchObject({ code: 'UNSUPPORTED_KEM_KEY', kind })
  }
})
