import { audienceConfirmation } from '@kokuin/capability'
import { b64uToJSON } from '@sozai/json'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { verifyLeafCredential } from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import * as mls from '../src/index.js'
import { fixtureLookup, rememberRawToken, rememberToken } from './fixtures/capability-tokens.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFixtureIdentity } from './fixtures/device.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'
import { agent } from './fixtures/lifecycle-pipeline.js'

const payloadOf = (token: string): Record<string, unknown> => {
  const payload = token.split('.')[1]
  if (payload == null) throw new Error('missing payload')
  return b64uToJSON(payload)
}

afterEach(() => vi.restoreAllMocks())

describe('capability issuing', () => {
  test('mintLeafCapability with member writes mbr and refuses self-issue', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const params = {
      now: Date.now,
      signer: f.trusted,
      controllerID: f.controller.id,
      audience: f.device.id,
      leafKey: f.device.writeKey.publicKey,
      exp: 3000,
      member: { add: 'member-add', g: 0 },
    }
    for (const mint of [mls.mintLeafCapability, mls.mintTrustedGrant]) {
      const token = await mint(params)
      expect(payloadOf(token)).toMatchObject({
        iss: f.trusted.longForm,
        sub: f.controller.id,
        aud: f.device.id,
        mbr: { add: 'member-add', g: 0 },
        iat: 2000,
        exp: 3000,
      })
      await expect(mint({ ...params, audience: f.trusted.id })).rejects.toMatchObject({
        detail: 'self-issued',
      })
    }
  })

  test('mints a direct leaf at the seven-day ceiling with the required pins', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const token = await mls.mintLeafCapability({
      now: Date.now,
      signer: f.controller,
      controllerID: f.controller.id,
      audience: f.device.id,
      leafKey: f.device.writeKey.publicKey,
      exp: 606800,
    })
    expect(payloadOf(token)).toMatchObject({
      iss: f.controller.id,
      sub: f.controller.id,
      aud: f.device.id,
      iat: 2000,
      exp: 606800,
      act: 'authenticate',
      res: 'kumiai/mls-leaf',
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.device.writeKey.publicKey }),
    })
    expect(payloadOf(token).cap).toBeUndefined()
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: makeMLSCredential({
          identity: await agent(41),
          controller: {
            id: f.controller.id,
            head: fixtureHead([f.inception]),
            capabilityDigest: rememberToken(token),
          },
        }),
        signaturePublicKey: f.device.writeKey.publicKey,
      }),
    ).resolves.toBeUndefined()
  })

  test('mints a trusted grant at the 365-day ceiling', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const parent = rememberRawToken(
      await mls.mintTrustedGrant({
        now: Date.now,
        signer: f.controller,
        controllerID: f.controller.id,
        audience: f.trusted.id,
        leafKey: f.trusted.writeKey.publicKey,
        exp: 31538000,
      }),
    )
    expect(payloadOf(parent)).toMatchObject({
      iss: f.controller.id,
      sub: f.controller.id,
      aud: f.trusted.id,
      iat: 2000,
      exp: 31538000,
      act: 'authenticate',
      res: 'kumiai/mls-leaf',
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.trusted.writeKey.publicKey }),
    })
    expect(payloadOf(parent).cap).toBeUndefined()
  })

  test('mints a child at its parent expiry and embeds the parent', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const token = await mls.mintLeafCapability({
      now: Date.now,
      signer: f.trusted,
      controllerID: f.controller.id,
      audience: f.device.id,
      leafKey: f.device.writeKey.publicKey,
      exp: 10000,
      parent: f.parent,
    })
    expect(payloadOf(token)).toMatchObject({
      iss: f.trusted.longForm,
      sub: f.controller.id,
      aud: f.device.id,
      iat: 2000,
      exp: 10000,
      capDigest: rememberToken(f.parent),
    })
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: f.credential(token),
        signaturePublicKey: f.device.writeKey.publicKey,
      }),
    ).resolves.toBeUndefined()
  })

  test('ignores a member claim beside a parent digest', async () => {
    const f = await leafCapabilityFixture({ child: { mbr: 'unread' } })
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: f.credential(),
        signaturePublicKey: f.device.writeKey.publicKey,
      }),
    ).resolves.toBeUndefined()
  })

  test.each([
    ['leaf', 606801],
    ['trusted', 31538001],
    ['leaf', 2000],
    ['trusted', 2000],
    ['leaf', Number.NaN],
    ['trusted', Number.NaN],
    ['leaf', Number.POSITIVE_INFINITY],
    ['trusted', Number.POSITIVE_INFINITY],
    ['leaf', Number.NEGATIVE_INFINITY],
    ['leaf', 1999],
  ] as const)('refuses invalid %s expiry %s', async (kind, exp) => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const mint = kind === 'leaf' ? mls.mintLeafCapability : mls.mintTrustedGrant
    await expect(
      mint({
        now: Date.now,
        signer: f.controller,
        controllerID: f.controller.id,
        audience: f.device.id,
        leafKey: f.device.writeKey.publicKey,
        exp,
      }),
    ).rejects.toMatchObject({
      name: 'LeafBindingError',
      detail: 'lifetime-cap',
    })
  })

  test('refuses self-audience and child expiry beyond its parent', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const params = {
      now: Date.now,
      signer: f.trusted,
      controllerID: f.controller.id,
      audience: f.device.id,
      leafKey: f.device.writeKey.publicKey,
      exp: 10000,
      parent: f.parent,
    }
    await expect(
      mls.mintLeafCapability({ ...params, audience: f.trusted.id }),
    ).rejects.toMatchObject({ detail: 'self-issued' })
    await expect(mls.mintLeafCapability({ ...params, exp: 10001 })).rejects.toMatchObject({
      detail: 'child-outlives-parent',
    })
  })

  test('requires a controller signer for a direct grant', async () => {
    const f = await leafCapabilityFixture()
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const params = {
      now: Date.now,
      signer: f.trusted,
      controllerID: f.controller.id,
      audience: f.device.id,
      leafKey: f.device.writeKey.publicKey,
      exp: 3000,
    }
    await expect(mls.mintLeafCapability(params)).rejects.toMatchObject({
      detail: 'issuer-mismatch',
    })
    await expect(mls.mintTrustedGrant(params)).rejects.toMatchObject({ detail: 'issuer-mismatch' })
  })

  test.each([
    { iat: undefined },
    { exp: undefined },
    { exp: 2000 },
    { iat: 2001 },
    { nbf: 2001 },
    { sub: 'did:key:foreign' },
    { aud: 'did:key:foreign' },
    { cnf: { kid: 'bad-key' } },
    { act: 'manage', res: 'kumiai/devices' },
    { capDigest: rememberToken('extra-parent') },
  ])('refuses an unsuitable parent %j', async (parent) => {
    const f = await leafCapabilityFixture({ parent })
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    await expect(
      mls.mintLeafCapability({
        now: Date.now,
        signer: f.trusted,
        controllerID: f.controller.id,
        audience: f.device.id,
        leafKey: f.device.writeKey.publicKey,
        exp: 3000,
        parent: f.parent,
      }),
    ).rejects.toBeInstanceOf(Error)
  })

  test('supports a trusted peer identity without resolving its DID', async () => {
    const f = await leafCapabilityFixture()
    const trusted = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(91) })
    vi.spyOn(Date, 'now').mockReturnValue(2000000)
    const parent = rememberRawToken(
      await mls.mintTrustedGrant({
        now: Date.now,
        signer: f.controller,
        controllerID: f.controller.id,
        audience: trusted.id,
        leafKey: trusted.writeKey.publicKey,
        exp: 10000,
      }),
    )
    for (let i = 0; i < 2; i++) {
      const token = await mls.mintLeafCapability({
        now: Date.now,
        signer: trusted,
        controllerID: f.controller.id,
        audience: f.device.id,
        leafKey: f.device.writeKey.publicKey,
        exp: 3000,
        parent,
      })
      await expect(
        verifyLeafCredential({
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
          },
          credential: f.credential(token),
          signaturePublicKey: f.device.writeKey.publicKey,
        }),
      ).resolves.toBeUndefined()
    }
  })
})

test('injected clock stamps signed capability issuance', async () => {
  const f = await leafCapabilityFixture()
  const token = await mls.mintLeafCapability({
    signer: f.controller,
    controllerID: f.controller.id,
    audience: f.device.id,
    leafKey: f.device.writeKey.publicKey,
    now: () => 1_700_000_000 * 1000,
    exp: 1_700_000_100,
  })
  expect(payloadOf(token).iat).toBe(1_700_000_000)
})
