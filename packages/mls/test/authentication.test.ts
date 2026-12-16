import { createIdentity, getSignatureInfo, randomIdentity } from '@kokuin/token'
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
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'

describe('createDIDAuthenticationService', () => {
  const authService = createDIDAuthenticationService({
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })

  test('validates matching DID and public key from JSON credential', async () => {
    const alice = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const credential = makeMLSCredential({ identity: alice })
    const result = await authService.validateCredential(credential, alice.publicKey)
    expect(result).toBe(true)
  })

  test('rejects mismatched public key with JSON credential', async () => {
    const alice = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const bob = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'key',
    })
    const credential = makeMLSCredential({ identity: alice })
    const result = await authService.validateCredential(credential, bob.publicKey)
    expect(result).toBe(false)
  })

  test('returns false for non-basic credential type', async () => {
    const alice = randomIdentity()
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
    const alice = randomIdentity()
    const [, expectedPublicKey] = getSignatureInfo(alice.id)

    const identity = new TextEncoder().encode('not-a-did')
    const mlsCredential = { credentialType: 1 as const, identity }

    const result = await authService.validateCredential(mlsCredential, expectedPublicKey)
    expect(result).toBe(false)
  })

  test('uses ed25519 public key derived from identity privateKey', async () => {
    const alice = randomIdentity()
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
    const identity = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.publicKey)
    expect(ok).toBe(true)
  })

  test('accepts a peer4 multi-sig leaf bound to a non-primary key', async () => {
    const identity = await createIdentity({
      keys: [
        { purpose: 'sig', alg: 'EdDSA' },
        { purpose: 'sig', alg: 'EdDSA' },
      ],
      didMethod: 'peer:4',
    })
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const sigKeys = identity.keys.filter((k) => k.purpose === 'sig')
    const secondSigKey = sigKeys[1]
    if (secondSigKey === undefined) throw new Error('expected at least 2 sig keys')
    const ok = await service.validateCredential(credential, secondSigKey.publicKey)
    expect(ok).toBe(true)
  })

  test('rejects when peer4 credential is missing longForm', async () => {
    const identity = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const bytes = new TextEncoder().encode(JSON.stringify({ id: identity.id }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.publicKey)
    expect(ok).toBe(false)
  })

  test('rejects when longForm short form does not match id (hash-binding tamper)', async () => {
    const a = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const b = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const bytes = new TextEncoder().encode(JSON.stringify({ id: a.id, longForm: b.longForm }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, a.publicKey)
    expect(ok).toBe(false)
  })

  test('rejects when the leaf sig key is not in the doc', async () => {
    const a = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const wrongKey = new Uint8Array(32)
    const credential = makeMLSCredential({ identity: a })
    const service = createDIDAuthenticationService({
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
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, new Uint8Array(32))
    expect(ok).toBe(false)
  })

  test('accepts a peer4 identity with mixed sig + kem keys (sig key binds, kem key ignored)', async () => {
    const identity = await createIdentity({
      keys: [
        { purpose: 'sig', alg: 'EdDSA' },
        { purpose: 'kem', alg: 'X-Wing' },
      ],
      didMethod: 'peer:4',
    })
    const credential = makeMLSCredential({ identity })
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    expect(await service.validateCredential(credential, identity.publicKey)).toBe(true)
    const kemKey = identity.keys.find((k) => k.purpose === 'kem')
    if (kemKey == null) throw new Error('expected a kem key')
    expect(await service.validateCredential(credential, kemKey.publicKey)).toBe(false)
  })

  test('rejects when peer4 doc has no authentication entries', async () => {
    const identity = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const { encodePeer4 } = await import('@kokuin/token')
    const sigKey = identity.keys.find((k) => k.purpose === 'sig')
    if (sigKey == null) throw new Error('expected a sig key')
    const tamperedDoc = {
      '@context': ['https://www.w3.org/ns/did/v1'],
      verificationMethod: identity.doc.verificationMethod,
    }
    const { longForm, shortForm } = encodePeer4(tamperedDoc)
    const bytes = new TextEncoder().encode(JSON.stringify({ id: shortForm, longForm }))
    const credential = { credentialType: defaultCredentialTypes.basic, identity: bytes }
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    expect(await service.validateCredential(credential, sigKey.publicKey)).toBe(false)
  })

  test('rejects non-basic credential type', async () => {
    const identity = await createIdentity({
      keys: [{ purpose: 'sig', alg: 'EdDSA' }],
      didMethod: 'peer:4',
    })
    const credential = {
      credentialType: 99 as unknown as typeof defaultCredentialTypes.basic,
      identity: (makeMLSCredential({ identity }) as { identity: Uint8Array }).identity,
    }
    const service = createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    })
    const ok = await service.validateCredential(credential, identity.publicKey)
    expect(ok).toBe(false)
  })
})

describe('batch authentication', () => {
  test('walks batches in order and stops on the first rejected credential', async () => {
    const identity = await randomIdentity()
    const item = {
      credential: makeMLSCredential({ identity }),
      signaturePublicKey: identity.publicKey,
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
      signaturePublicKey: identity.publicKey,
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
  const identity = randomIdentity()
  const other = randomIdentity()
  const credential = makeMLSCredential({ identity })
  const service = createDIDAuthenticationService({
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })
  expect(
    await service.validateCredentialBatch([
      [{ credential, signaturePublicKey: identity.publicKey }],
    ]),
  ).toEqual({ kind: 'ok' })
  await expect(
    service.validateCredentialBatch([[{ credential, signaturePublicKey: other.publicKey }]]),
  ).rejects.toMatchObject({ name: 'LeafBindingError', reason: 'identity-change' })
  expect(await service.validateCredential(credential, other.publicKey)).toBe(false)
})

test('DID batch authentication returns a rejection for unsupported credential types', async () => {
  const identity = randomIdentity()
  const service = createDIDAuthenticationService({
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
  })
  const credential = { credentialType: 99, data: new Uint8Array() }
  expect(
    await service.validateCredentialBatch([
      [{ credential, signaturePublicKey: identity.publicKey }],
    ]),
  ).toEqual({ kind: 'error', error: 'Could not validate credential' })
})

test('credential fixture rejects binding failures and rethrows unexpected errors', async () => {
  const identity = randomIdentity()
  const item = {
    credential: makeMLSCredential({ identity }),
    signaturePublicKey: identity.publicKey,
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
  const identity = randomIdentity()
  const other = randomIdentity()
  const credential = makeMLSCredential({ identity })
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  for (const params of [
    { signaturePublicKey: identity.publicKey },
    { signaturePublicKey: other.publicKey },
    { signaturePublicKey: identity.publicKey, deviceDenySet: () => new Set([identity.id]) },
  ]) {
    expect(
      await validateMemberCredential({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: [...fixtureLookup().held.values()],
        identity: credential.identity,
        ...params,
      }),
    ).toBe(
      await createDIDAuthenticationService({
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
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: [...fixtureLookup().held.values()],
      identity: bound.identity,
      signaturePublicKey: fixture.device.publicKey,
      ...params,
    }),
  ).toBe(false)
  expect(
    await createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      ...params,
    }).validateCredential(bound, fixture.device.publicKey),
  ).toBe(false)
})

test('a LeafBindingError yields false', async () => {
  const identity = randomIdentity()
  const other = randomIdentity()
  const credential = makeMLSCredential({ identity })
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  await expect(
    createDIDAuthenticationService({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredentialBatch([[{ credential, signaturePublicKey: other.publicKey }]]),
  ).rejects.toBeInstanceOf(LeafBindingError)
  expect(
    await validateMemberCredential({
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: [...fixtureLookup().held.values()],
      identity: credential.identity,
      signaturePublicKey: other.publicKey,
    }),
  ).toBe(false)
})
