import {
  createIdentity as createWriteIdentity,
  getSignatureInfo,
  randomIdentity as randomWriteIdentity,
} from '@kokuin/token'
import { ed25519 } from '@noble/curves/ed25519.js'
import { defaultCredentialTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { validateMemberCredential } from '../src/credential.js'
import { batchAuthService, createDIDAuthenticationService } from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { LeafBindingError } from '../src/errors.js'
import { acceptsCredential } from './fixtures/authentication.js'
import { fixtureLookup } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity, randomIdentity } from './fixtures/device.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'

describe('createDIDAuthenticationService', () => {
  const authService = createDIDAuthenticationService({
    directGrantsOnly: () => false,
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })

  test('validates matching DID and public key from JSON credential', async () => {
    const alice = await createWriteIdentity({
      keys: [{ purpose: 'write', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const credential = makeMLSCredential({ identity: alice })
    const result = await authService.validateCredential(credential, alice.writeKey.publicKey)
    expect(result).toBe(true)
  })

  test('an unrelated peer document cannot hide a denied did:key', async () => {
    const key = randomWriteIdentity()
    const peer = await createFixtureIdentity()
    const params = {
      tokens: [],
      signaturePublicKey: getSignatureInfo(key.id)[1],
      deviceDenySet: () => new Set([key.id]),
    }
    for (const longForm of [undefined, peer.longForm]) {
      const identity = new TextEncoder().encode(JSON.stringify({ id: key.id, longForm }))
      expect(
        await validateMemberCredential({ directGrantsOnly: () => false, ...params, identity }),
      ).toBe(false)
    }
  })

  test('rejects mismatched public key with JSON credential', async () => {
    const alice = await createWriteIdentity({
      keys: [{ purpose: 'write', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const bob = await createWriteIdentity({
      keys: [{ purpose: 'write', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const credential = makeMLSCredential({ identity: alice })
    const result = await authService.validateCredential(credential, bob.writeKey.publicKey)
    expect(result).toBe(false)
  })

  test('returns false for non-basic credential type', async () => {
    const alice = randomWriteIdentity()
    const [, expectedPublicKey] = getSignatureInfo(alice.id)

    const mlsCredential = {
      credentialType: 2 as const,
      certificates: [new Uint8Array(0)],
    }

    const result = await authService.validateCredential(
      mlsCredential as unknown as { credentialType: 1; identity: Uint8Array },
      expectedPublicKey,
    )
    expect(result).toBe(false)
  })

  test('returns false for invalid DID in identity', async () => {
    const alice = randomWriteIdentity()
    const [, expectedPublicKey] = getSignatureInfo(alice.id)

    const identity = new TextEncoder().encode('not-a-did')
    const mlsCredential = { credentialType: 1 as const, identity }

    const result = await authService.validateCredential(mlsCredential, expectedPublicKey)
    expect(result).toBe(false)
  })

  test('uses ed25519 public key derived from identity privateKey', async () => {
    const alice = randomWriteIdentity()
    const publicKeyFromEd25519 = ed25519.getPublicKey(alice.privateKey)
    const [, publicKeyFromDID] = getSignatureInfo(alice.id)

    expect(publicKeyFromDID).toEqual(publicKeyFromEd25519)

    const credential = makeMLSCredential({ identity: alice })
    const result = await authService.validateCredential(credential, publicKeyFromEd25519)
    expect(result).toBe(true)
  })
})

describe('createDIDAuthenticationService — peer4', () => {
  test('accepts a peer4 single-sig leaf bound to the doc verification method', async () => {
    const identity = await createFixtureIdentity({})
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.writeKey.publicKey)
    expect(ok).toBe(true)
  })

  test('rejects a peer4 leaf bound to the authority key', async () => {
    const identity = await createFixtureIdentity({})
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const sigKeys = identity.keys.filter((k) => k.purpose === 'authority')
    const secondSigKey = sigKeys[0]
    if (secondSigKey === undefined) throw new Error('expected an authority key')
    const ok = await service.validateCredential(credential, secondSigKey.publicKey)
    expect(ok).toBe(false)
  })

  test('rejects when peer4 credential is missing longForm', async () => {
    const identity = await createFixtureIdentity({})
    const bytes = new TextEncoder().encode(JSON.stringify({ id: identity.id }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.writeKey.publicKey)
    expect(ok).toBe(false)
  })

  test('rejects when longForm short form does not match id (hash-binding tamper)', async () => {
    const a = await createFixtureIdentity({})
    const b = await createFixtureIdentity({})
    const bytes = new TextEncoder().encode(JSON.stringify({ id: a.id, longForm: b.longForm }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, a.writeKey.publicKey)
    expect(ok).toBe(false)
  })

  test('rejects when the leaf sig key is not in the doc', async () => {
    const a = await createFixtureIdentity({})
    const wrongKey = new Uint8Array(32)
    const credential = makeMLSCredential({ identity: a })
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, wrongKey)
    expect(ok).toBe(false)
  })

  test('rejects non-JSON identity bytes', async () => {
    const credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode('not-json'),
    }
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, new Uint8Array(32))
    expect(ok).toBe(false)
  })

  test('accepts a peer4 identity with mixed sig + kem keys (sig key binds, kem key ignored)', async () => {
    const identity = await createFixtureIdentity({})
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    expect(await service.validateCredential(credential, identity.writeKey.publicKey)).toBe(true)
    const kemKey = identity.keys.find((k) => k.purpose === 'kem')
    if (kemKey == null) throw new Error('expected a kem key')
    expect(await service.validateCredential(credential, kemKey.publicKey)).toBe(false)
  })

  test('rejects when peer4 doc has no authentication entries', async () => {
    const identity = await createFixtureIdentity({})
    const { encodePeer4 } = await import('@kokuin/token')
    const sigKey = identity.keys.find((k) => k.purpose === 'write')
    if (sigKey == null) throw new Error('expected a sig key')
    const tamperedDoc = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      verificationMethod: identity.doc.verificationMethod,
    }
    const { longForm, shortForm } = encodePeer4(tamperedDoc)
    const bytes = new TextEncoder().encode(JSON.stringify({ id: shortForm, longForm }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    expect(await service.validateCredential(credential, sigKey.publicKey)).toBe(false)
  })

  test('rejects non-basic credential type', async () => {
    const identity = await createFixtureIdentity({})
    const credential = {
      credentialType: 99 as unknown as typeof defaultCredentialTypes.basic,
      identity: (makeMLSCredential({ identity }) as { identity: Uint8Array }).identity,
    }
    const service = createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.writeKey.publicKey)
    expect(ok).toBe(false)
  })
})

describe('batch authentication', () => {
  test('walks batches in order and stops on the first rejected credential', async () => {
    const identity = await randomIdentity()
    const item = {
      credential: makeMLSCredential({ identity }),
      signaturePublicKey: identity.writeKey.publicKey,
    }
    const rejected = { ...item, signaturePublicKey: new Uint8Array([2]) }
    const accepted = { ...item, signaturePublicKey: new Uint8Array([1]) }
    const seen: Array<number> = []
    const service = batchAuthService(async (candidate) => {
      seen.push(candidate.signaturePublicKey[0] ?? 0)
      return candidate !== rejected
    })
    expect(service.batchSize).toBe(32)
    expect(await service.validateCredentialBatch([[accepted], [rejected, item]])).toEqual({
      kind: 'error',
      error: 'Could not validate credential',
    })
    expect(seen).toEqual([1, 2])
  })

  test('accepts empty batches and propagates validation errors unchanged', async () => {
    const identity = await randomIdentity()
    const item = {
      credential: makeMLSCredential({ identity }),
      signaturePublicKey: identity.writeKey.publicKey,
    }
    const error = new LeafBindingError('identity-change')
    const service = batchAuthService(async () => {
      throw error
    }, 1)
    expect(service.batchSize).toBe(1)
    expect(await service.validateCredentialBatch([[]])).toEqual({ kind: 'ok' })
    await expect(service.validateCredentialBatch([[item]])).rejects.toBe(error)
  })
})

test('DID batch authentication accepts valid credentials and exposes typed binding failures', async () => {
  const identity = await randomIdentity()
  const other = await randomIdentity()
  const credential = makeMLSCredential({ identity })
  const service = createDIDAuthenticationService({
    directGrantsOnly: () => false,
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })
  expect(
    await service.validateCredentialBatch([
      [{ credential, signaturePublicKey: identity.writeKey.publicKey }],
    ]),
  ).toEqual({ kind: 'ok' })
  await expect(
    service.validateCredentialBatch([
      [{ credential, signaturePublicKey: other.writeKey.publicKey }],
    ]),
  ).rejects.toMatchObject({ name: 'LeafBindingError', detail: 'identity-change' })
  expect(await service.validateCredential(credential, other.writeKey.publicKey)).toBe(false)
})

test('DID batch authentication returns a rejection for unsupported credential types', async () => {
  const identity = await randomIdentity()
  const service = createDIDAuthenticationService({
    directGrantsOnly: () => false,
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })
  const credential = { credentialType: 99, data: new Uint8Array() }
  expect(
    await service.validateCredentialBatch([
      [{ credential, signaturePublicKey: identity.writeKey.publicKey }],
    ]),
  ).toEqual({ kind: 'error', error: 'Could not validate credential' })
})

test('credential fixture rejects binding failures and rethrows unexpected errors', async () => {
  const identity = await randomIdentity()
  const item = {
    credential: makeMLSCredential({ identity }),
    signaturePublicKey: identity.writeKey.publicKey,
  }
  const denied = batchAuthService(async () => {
    throw new LeafBindingError('denied-id')
  })
  expect(await acceptsCredential(denied, item)).toBe(false)
  const failure = new Error('authentication backend unavailable')
  const unavailable = batchAuthService(async () => {
    throw failure
  })
  await expect(acceptsCredential(unavailable, item)).rejects.toBe(failure)
})

test('validateMemberCredential matches the engine authentication service', async () => {
  const identity = await randomIdentity()
  const other = await randomIdentity()
  const credential = makeMLSCredential({ identity })
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  for (const params of [
    { signaturePublicKey: identity.writeKey.publicKey },
    { signaturePublicKey: other.writeKey.publicKey },
    {
      signaturePublicKey: identity.writeKey.publicKey,
      deviceDenySet: () => new Set([identity.id]),
    },
  ]) {
    expect(
      await validateMemberCredential({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: [...fixtureLookup().held.values()],
        identity: credential.identity,
        ...params,
      }),
    ).toBe(
      await createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        ...params,
      }).validateCredential(credential, params.signaturePublicKey),
    )
  }
  const fixture = await leafCapabilityFixture()
  const bound = fixture.credential()
  if (!('identity' in bound)) throw new Error('Expected basic credential')
  const params = { leafLifetime: () => 1 }
  expect(
    await validateMemberCredential({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: [...fixtureLookup().held.values()],
      identity: bound.identity,
      signaturePublicKey: fixture.device.writeKey.publicKey,
      ...params,
    }),
  ).toBe(false)
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      ...params,
    }).validateCredential(bound, fixture.device.writeKey.publicKey),
  ).toBe(false)
})

test('a LeafBindingError yields false', async () => {
  const identity = await randomIdentity()
  const other = await randomIdentity()
  const credential = makeMLSCredential({ identity })
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  await expect(
    createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredentialBatch([[{ credential, signaturePublicKey: other.writeKey.publicKey }]]),
  ).rejects.toBeInstanceOf(LeafBindingError)
  expect(
    await validateMemberCredential({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: [...fixtureLookup().held.values()],
      identity: credential.identity,
      signaturePublicKey: other.writeKey.publicKey,
    }),
  ).toBe(false)
})
