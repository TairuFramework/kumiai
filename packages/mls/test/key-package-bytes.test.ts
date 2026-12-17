import { Buffer } from 'node:buffer'
import { encode, keyPackageDecoder, keyPackageEncoder } from 'ts-mls'
import { expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  createLastResortKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import {
  keyPackageBytes,
  keyPackageRef,
  privateKeyPackageBytes,
  readKeyPackageInfo,
  UnsupportedCredentialError,
  UnsupportedEngineError,
  UnsupportedStateVersionError,
} from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'

test('byte constructors copy their input', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const publicInput = Uint8Array.from(bundle.publicPackage)
  const privateInput = Buffer.from(bundle.privatePackage)
  const publicCopy = keyPackageBytes(publicInput)
  const privateCopy = privateKeyPackageBytes(privateInput)
  publicInput.fill(0xff)
  privateInput.fill(0xff)
  expect(publicCopy).toEqual(bundle.publicPackage)
  expect(Uint8Array.from(privateCopy)).toEqual(bundle.privatePackage)
  expect(publicCopy).not.toBe(publicInput)
  expect(privateCopy).not.toBe(privateInput)
})

test('keyPackageBytes rejects non-key-package bytes', () => {
  expect(() => keyPackageBytes(new Uint8Array([1, 2, 3]))).toThrow()
})

test('public bytes are RFC 9420', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  expect(Array.from(bundle.publicPackage.subarray(0, 4))).toEqual([0, 1, 0xf0, 0x0d])
})

test('readKeyPackageInfo reads the leaf lifetime', async () => {
  for (const [create, days] of [
    [createKeyPackageBundle, 30],
    [createLastResortKeyPackageBundle, 90],
  ] as const) {
    const bundle = await create({ identity: await randomIdentity(), now: () => 1_700_000_000_000 })
    expect(readKeyPackageInfo(bundle.publicPackage).notAfter).toBe(
      BigInt(1_700_000_000 + days * 86_400),
    )
  }
})

test('readKeyPackageInfo copies the leaf signature public key', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const decoded = keyPackageDecoder(bundle.publicPackage, 0)
  if (decoded == null) throw new Error('decode failed')
  const expected = decoded[0].leafNode.signaturePublicKey
  const info = readKeyPackageInfo(bundle.publicPackage)
  expect(info.signaturePublicKey).toEqual(expected)
  info.signaturePublicKey.fill(0)
  expect(readKeyPackageInfo(bundle.publicPackage).signaturePublicKey).toEqual(expected)
})

test('readKeyPackageInfo reports the type of a non-basic credential', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const decoded = keyPackageDecoder(bundle.publicPackage, 0)
  if (decoded == null) throw new Error('decode failed')
  for (const credential of [
    { credentialType: 2, certificates: [] },
    { credentialType: 3, data: new Uint8Array([1, 2, 3]) },
  ] as const) {
    const forged = {
      ...decoded[0],
      leafNode: { ...decoded[0].leafNode, credential },
    } as (typeof decoded)[0]
    const bytes = keyPackageBytes(encode(keyPackageEncoder, forged))
    const error = (() => {
      try {
        readKeyPackageInfo(bytes)
      } catch (cause) {
        return cause
      }
    })()
    expect(error).toBeInstanceOf(UnsupportedCredentialError)
    expect((error as UnsupportedCredentialError).credentialType).toBe(credential.credentialType)
  }
})

async function joinFixture() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error('Missing ledger entry')
      return token
    })
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: bob,
    now: Date.now,
  })
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: alice,
    now: Date.now,
    groupID: 'group:byte-copy',
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: keyPackageBytes(Uint8Array.from(bundle.publicPackage)),
  })
  return {
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: {
      ...bundle,
      publicPackage: keyPackageBytes(Uint8Array.from(bundle.publicPackage)),
      privatePackage: privateKeyPackageBytes(Buffer.from(bundle.privatePackage)),
    },
    options: { resolveLedgerEntries },
  }
}

test('a bundle survives a byte copy', async () => {
  const params = await joinFixture()
  const { group } = await processWelcome(params)
  expect(group.findMemberLeafIndex(params.identity.id)).not.toBeNull()
})

test('an unknown-engine private package is refused', async () => {
  const params = await joinFixture()
  new DataView(params.keyPackageBundle.privatePackage.buffer).setUint16(1, 2)
  await expect(processWelcome(params)).rejects.toBeInstanceOf(UnsupportedEngineError)
})

test('byte constructors reject truncated and trailing payloads', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  for (const [bytes, brandBytes] of [
    [bundle.publicPackage, keyPackageBytes],
    [bundle.privatePackage, privateKeyPackageBytes],
  ] as const) {
    expect(() => brandBytes(bytes.subarray(0, bytes.length - 1))).toThrow()
    expect(() => brandBytes(new Uint8Array([...bytes, 0]))).toThrow()
  }
})

test('key package refs survive copies and use canonical base64', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const other = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const ref = await keyPackageRef({ keyPackage: bundle.publicPackage })
  expect(
    await keyPackageRef({ keyPackage: keyPackageBytes(Uint8Array.from(bundle.publicPackage)) }),
  ).toBe(ref)
  expect(await keyPackageRef({ keyPackage: other.publicPackage })).not.toBe(ref)
  expect(Buffer.from(ref, 'base64')).toHaveLength(64)
  expect(Buffer.from(ref, 'base64').toString('base64')).toBe(ref)
})

test('private envelopes distinguish unsupported versions and formats', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    identity: await randomIdentity(),
    now: Date.now,
  })
  const bytes = Uint8Array.from(bundle.privatePackage)
  expect(Array.from(bytes.subarray(0, 5))).toEqual([1, 0, 1, 0, 1])
  expect(new DataView(bytes.buffer).getUint32(5)).toBe(bytes.length - 9)
  bytes[0] = 2
  expect(() => privateKeyPackageBytes(bytes)).toThrow(UnsupportedStateVersionError)
  bytes[0] = 1
  new DataView(bytes.buffer).setUint16(3, 2)
  expect(() => privateKeyPackageBytes(bytes)).toThrow(UnsupportedEngineError)
})
