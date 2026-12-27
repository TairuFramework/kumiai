import { audienceConfirmation, now } from '@kokuin/capability'
import {
  createAdd,
  createRemove,
  createRotate,
  digestOf,
  EPOCH_SATURATED,
  epochHeads,
  foldLog,
  type SignedEvent,
  snapshotOf,
} from '@kokuin/controller'
import { createNapiCrypto } from '@kokuin/crypto-napi'
import { encodePublicKey, normalizeDID, stringifyToken } from '@kokuin/token'
import { type Credential, defaultCredentialTypes, nodeTypes } from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import type { ControllerBinding } from '../src/credential.js'
import {
  createDIDAuthenticationService,
  type JudgingContext,
  verifyLeafCredential,
} from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { NativeContext as EngineContext } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import { LeafBindingError } from '../src/errors.js'
import { deviceDenyHolderFor } from '../src/group-context.js'
import { rejectionReason, validateEntry } from '../src/lifecycle.js'
import {
  cascadeOf,
  claimsFor,
  effectiveAuthorityOf,
  effectOf,
  memberRootStatus,
} from '../src/member-root.js'
import { type ControllerProjection, registryForLog, registrySeed } from '../src/registry.js'
import { acceptsCredential } from './fixtures/authentication.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureLookup, rememberToken } from './fixtures/capability-tokens.js'
import { revokeChain, rotateChain } from './fixtures/controller-chain.js'
import { buildEpoch, saturatedLog, saturatedRegistry } from './fixtures/controller-epoch.js'
import {
  fixtureChain,
  fixtureHead,
  fixtureResolveControllerChain,
} from './fixtures/controller-head.js'
import { createFixtureIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'
import { agent, pipelineGroup, rawBundle } from './fixtures/lifecycle-pipeline.js'

const resolverCalls = vi.hoisted(() => ({ dids: [] as Array<string> }))
vi.mock('@kokuin/controller', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@kokuin/controller')>()
  return {
    ...actual,
    createControllerResolver: (
      resolverOptions: Parameters<typeof actual.createControllerResolver>[0],
    ) =>
      actual.createControllerResolver({
        ...resolverOptions,
        loadLog: async (did: string) => {
          resolverCalls.dids.push(did)
          return resolverOptions.loadLog(did)
        },
      }),
  }
})

const credentialOf = (identity: Uint8Array): Credential =>
  ({ credentialType: defaultCredentialTypes.basic, identity }) as Credential

type ValidateParams = {
  identity: Uint8Array
  key: Uint8Array
  denySet?: () => ReadonlySet<string>
}

const validate = ({ identity, key, denySet }: ValidateParams) =>
  createDIDAuthenticationService({
    directGrantsOnly: () => false,
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
    ...(denySet ? { deviceDenySet: denySet } : undefined),
  }).validateCredential(credentialOf(identity), key)

describe('validateCredential — bound did:kokuin leaf', () => {
  test('A1: accepts a valid bound write-key leaf', async () => {
    const leaf = await buildBoundLeaf({ deviceMethod: 'key' })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(true)
  })

  test('A2: accepts a valid bound leaf, did:peer:4 device with longForm', async () => {
    const leaf = await buildBoundLeaf({ deviceMethod: 'peer:4' })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(true)
  })

  test('R1: rejects a controller.id that is not did:kokuin', async () => {
    const leaf = await buildBoundLeaf({
      mutate: (id, b) => ({ ...id, controller: { ...b, id: 'did:web:evil.example' } }),
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R2: rejects a prefix whose inception hashes to another profile', async () => {
    const other = await buildBoundLeaf({ controllerSeed: new Uint8Array(32).fill(99) })
    const leaf = await buildBoundLeaf({
      mutate: (id, b) => ({
        ...id,
        controller: {
          ...b,
          head: JSON.parse(new TextDecoder().decode(other.identity)).controller.head,
        },
      }),
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R3: rejects a tampered capability signature', async () => {
    const leaf = await buildBoundLeaf({
      mutate: (id, b) => ({
        ...id,
        controller: { ...b, capabilityDigest: `${b.capabilityDigest}x` },
      }),
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R4: rejects a capability whose aud is another device', async () => {
    const leaf = await buildBoundLeaf({ capabilityOverrides: { aud: 'did:key:zSomeoneElse' } })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R5: rejects a capability lacking the mls-leaf grant', async () => {
    const leaf = await buildBoundLeaf({ capabilityOverrides: { act: 'read', res: 'other' } })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('rejects a capability whose expiry precedes issuance', async () => {
    const leaf = await buildBoundLeaf({ capabilityOverrides: { exp: now() - 10 } })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R7: rejects a capability with no exp (device policy)', async () => {
    const leaf = await buildBoundLeaf({ capabilityOverrides: { exp: undefined } })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R7: rejects a capability whose exp is beyond the device policy ceiling (30d > 7d max)', async () => {
    const leaf = await buildBoundLeaf({
      capabilityOverrides: { exp: now() + 30 * 24 * 60 * 60 },
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R8: rejects when cnf pins a different key', async () => {
    const leaf = await buildBoundLeaf({
      capabilityOverrides: {
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: new Uint8Array(32).fill(1) }),
      },
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('R9: rejects when the leaf key differs from the device id key', async () => {
    const leaf = await buildBoundLeaf()
    expect(await validate({ identity: leaf.identity, key: new Uint8Array(32).fill(2) })).toBe(false)
  })

  test('R11: rejects when the deny set contains the device id', async () => {
    const leaf = await buildBoundLeaf()
    const denySet = () => new Set([leaf.deviceID])
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey, denySet })).toBe(false)
  })

  test('R12: a throwing deviceDenySet provider fails closed (never throws past the boundary)', async () => {
    const leaf = await buildBoundLeaf()
    const throwingDenySet = () => {
      throw new Error('deny provider exploded')
    }
    await expect(
      validate({ identity: leaf.identity, key: leaf.deviceKey, denySet: throwingDenySet }),
    ).resolves.toBe(false)
  })

  test('R10: rejects a prefix the sync fold cannot fold (authority-only violated)', async () => {
    const leaf = await buildBoundLeaf({
      mutate: (id, b) => ({
        ...id,
        controller: {
          ...b,
          head: fixtureHead([
            ...fixtureChain(b.head),
            { event: { v: 1, t: 'rev', crit: true }, sigs: [] } as unknown as SignedEvent,
          ]),
        },
      }),
    })
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(false)
  })

  test('validation never queries a DID other than the embedded controller (zero-sidecar)', async () => {
    resolverCalls.dids.length = 0
    const leaf = await buildBoundLeaf()
    expect(await validate({ identity: leaf.identity, key: leaf.deviceKey })).toBe(true)
    expect(resolverCalls.dids).toEqual([leaf.controllerID])
  })
})

describe('offline leaf credential verification', () => {
  test('rejects foreign self-issuance with a typed reason and at the boolean boundary', async () => {
    const f = await leafCapabilityFixture()
    const token = await f.device.signAuthorityToken({
      embedLongForm: true,
      payload: { ...f.childPayload, capDigest: undefined },
    })
    const credential = f.credential(`${token.data}.${token.signature}`)
    const clock = vi.spyOn(Date, 'now').mockReturnValue(2000000)
    try {
      expect(
        await createDIDAuthenticationService({
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        }).validateCredential(credential, f.device.writeKey.publicKey),
      ).toBe(false)
      await expect(
        verifyLeafCredential({
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
          },
          credential,
          signaturePublicKey: f.device.writeKey.publicKey,
        }),
      ).rejects.toMatchObject({
        name: 'LeafBindingError',
        detail: 'issuer-mismatch',
      })
    } finally {
      clock.mockRestore()
    }
  })

  test('refuses a member-issued grant without a lifecycle judging context', async () => {
    const f = await leafCapabilityFixture()
    const trusted = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(61) })
    const initial = await foldLog({
      did: f.controller.id,
      input: { chain: [f.inception], events: [] },
    })
    if (!initial.ok) throw new Error(initial.reason)
    const add = await createAdd({
      seed: new Uint8Array(32).fill(31),
      profile: 0,
      did: f.controller.id,
      head: initial.head,
      parents: [initial.head.epoch],
      member: {
        did: trusted.longForm,
        key: encodePublicKey({ publicKey: trusted.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 10000,
      },
    })
    const epoch = await foldLog({
      did: f.controller.id,
      input: { chain: [f.inception], events: [add] },
    })
    if (!epoch.ok) throw new Error(epoch.reason)
    expect(epoch.applied).toContain(digestOf(add.event))
    const rotate = await createRotate({
      seed: new Uint8Array(32).fill(31),
      profile: 0,
      did: f.controller.id,
      prior: f.inception.event,
      state: epoch.head,
      snapshot: snapshotOf({ state: epoch.head }),
    })
    const prefix = [f.inception, rotate]
    const folded = await foldLog({ did: f.controller.id, input: { chain: prefix, events: [] } })
    if (!folded.ok) throw new Error(folded.reason)
    expect(rotate.event.m).toEqual([
      {
        did: trusted.longForm,
        key: encodePublicKey({ publicKey: trusted.writeKey.publicKey, alg: 'EdDSA' }),
        add: digestOf(add.event),
        lease: 10000,
      },
    ])
    expect(folded.head.members.get(digestOf(add.event))?.effective).toBe(true)
    const capability = stringifyToken(
      await trusted.signAuthorityToken({
        embedLongForm: true,
        payload: {
          ...f.childPayload,
          capDigest: undefined,
          mbr: { add: digestOf(add.event), g: folded.head.gen },
        },
      }),
    )
    const original = f.credential(capability)
    const parsed = JSON.parse(
      new TextDecoder().decode((original as { identity: Uint8Array }).identity),
    )
    parsed.controller.head = fixtureHead(prefix)
    const credential: Credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(JSON.stringify(parsed)),
    }
    const error = await verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential,
      signaturePublicKey: f.device.writeKey.publicKey,
    }).catch((error: unknown) => error)
    expect(error).toBeInstanceOf(LeafBindingError)
    expect(error).toMatchObject({ detail: 'controller-mismatch' })
    expect(
      await createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      }).validateCredential(credential, f.device.writeKey.publicKey),
    ).toBe(false)
  })

  test('accepts a trusted delegation without resolving the trusted DID', async () => {
    const f = await leafCapabilityFixture()
    resolverCalls.dids.length = 0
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
    expect(
      await createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      }).validateCredential(f.credential(), f.device.writeKey.publicKey),
    ).toBe(true)
    expect(resolverCalls.dids.every((did) => did === f.controller.id)).toBe(true)
    expect(resolverCalls.dids.length).toBeGreaterThan(0)
  })

  test.each([
    ['nested parent', { depth: true }, 'chain-depth'],
    ['child outlives parent', { child: { exp: 10001 } }, 'child-outlives-parent'],
    ['wrong subject', { child: { sub: 'did:key:foreign' } }, 'subject-mismatch'],
    ['parent exceeds ceiling', { parent: { exp: 31537001 } }, 'lifetime-cap'],
    ['issuer differs from parent audience', { wrongSigner: true }, 'issuer-mismatch'],
  ] as const)('rejects %s', async (_name, options, reason) => {
    const f = await leafCapabilityFixture(options)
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
    ).rejects.toMatchObject({
      detail: reason,
    })
    expect(
      await createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      }).validateCredential(f.credential(), f.device.writeKey.publicKey),
    ).toBe(false)
  })

  test('rejects a child addressed to its trusted issuer', async () => {
    const f = await leafCapabilityFixture()
    const token = await f.trusted.signAuthorityToken({
      embedLongForm: true,
      payload: {
        ...f.childPayload,
        aud: f.trusted.id,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.trusted.writeKey.publicKey }),
      },
    })
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: f.credential(`${token.data}.${token.signature}`, f.trusted.id),
        signaturePublicKey: f.trusted.writeKey.publicKey,
      }),
    ).rejects.toMatchObject({ detail: 'self-issued' })
  })

  test('rejects a group-denied trusted issuer', async () => {
    const f = await leafCapabilityFixture()
    const deps = {
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      deviceDenySet: () => new Set([f.trusted.id]),
    }
    await expect(
      verifyLeafCredential({
        credential: f.credential(),
        signaturePublicKey: f.device.writeKey.publicKey,
        deps,
      }),
    ).rejects.toMatchObject({ detail: 'denied-issuer' })
    expect(
      await createDIDAuthenticationService(deps).validateCredential(
        f.credential(),
        f.device.writeKey.publicKey,
      ),
    ).toBe(false)
  })

  test('denies floating leaves using the group deny set', async () => {
    const f = await leafCapabilityFixture()
    const credential: Credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(
        JSON.stringify({ id: f.device.id, longForm: f.device.longForm }),
      ),
    }
    const deps = {
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      deviceDenySet: () => new Set([f.device.id]),
    }
    await expect(
      verifyLeafCredential({ credential, signaturePublicKey: f.device.writeKey.publicKey, deps }),
    ).rejects.toMatchObject({
      detail: 'denied-id',
    })
    expect(
      await createDIDAuthenticationService(deps).validateCredential(
        credential,
        f.device.writeKey.publicKey,
      ),
    ).toBe(false)
  })

  test('receiver clocks cannot change direct or delegated verdicts', async () => {
    const f = await leafCapabilityFixture()
    const direct = await f.controller.signToken({
      payload: { ...f.childPayload, capDigest: undefined },
    })
    const credentials = [
      f.credential(),
      makeMLSCredential({
        identity: await agent(41),
        controller: {
          id: f.controller.id,
          head: fixtureHead([f.inception]),
          capabilityDigest: rememberToken(stringifyToken(direct)),
        },
      }),
    ]
    const clock = vi.spyOn(Date, 'now')
    try {
      clock.mockReturnValue(0)
      const a = await Promise.all(
        credentials.map((credential) =>
          createDIDAuthenticationService({
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
          }).validateCredential(credential, f.device.writeKey.publicKey),
        ),
      )
      clock.mockReturnValue(100000000)
      const b = await Promise.all(
        credentials.map((credential) =>
          createDIDAuthenticationService({
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
          }).validateCredential(credential, f.device.writeKey.publicKey),
        ),
      )
      expect(a).toEqual([true, true])
      expect(a).toEqual(b)
      clock.mockImplementation(() => {
        throw new Error('verification read the clock')
      })
      for (const credential of credentials)
        await expect(
          verifyLeafCredential({
            deps: {
              directGrantsOnly: () => false,
              resolveControllerChain: fixtureResolveControllerChain,
              tokens: fixtureLookup,
            },
            credential,
            signaturePublicKey: f.device.writeKey.publicKey,
          }),
        ).resolves.toBeUndefined()
    } finally {
      clock.mockRestore()
    }
  })

  test.each([
    { iat: undefined },
    { exp: undefined },
    { exp: 2000 },
    { cnf: null },
    { cnf: { kid: 'bad-key' } },
    { cnf: { jku: 'https://example.com/key' } },
    { cnf: { kid: 'bad-key', jwk: {} } },
    { nbf: 2001 },
  ])('fails closed on malformed child claims %j', async (child) => {
    const f = await leafCapabilityFixture({ child })
    expect(
      await createDIDAuthenticationService({
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      }).validateCredential(f.credential(), f.device.writeKey.publicKey),
    ).toBe(false)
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
    ).rejects.toBeInstanceOf(Error)
  })

  test.each(['iat', 'exp', 'nbf'])('fails closed on non-finite wire %s', async (claim) => {
    const f = await leafCapabilityFixture()
    for (const value of ['1e400', '-1e400', 'null']) {
      const payload = JSON.stringify({
        ...f.childPayload,
        iss: f.trusted.id,
        [claim]: '__invalid__',
      }).replace('"__invalid__"', value)
      const credential = f.credential(f.rawChild(payload))
      expect(
        await createDIDAuthenticationService({
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        }).validateCredential(credential, f.device.writeKey.publicKey),
      ).toBe(false)
      await expect(
        verifyLeafCredential({
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
          },
          credential,
          signaturePublicKey: f.device.writeKey.publicKey,
        }),
      ).rejects.toBeInstanceOf(Error)
    }
  })

  test('reads lifetime providers for each verdict', async () => {
    const f = await leafCapabilityFixture()
    let leafLifetime = 1000
    let trustedGrantLifetime = 9000
    const deps = {
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      leafLifetime: () => leafLifetime,
      trustedGrantLifetime: () => trustedGrantLifetime,
    }
    const service = createDIDAuthenticationService(deps)
    expect(await service.validateCredential(f.credential(), f.device.writeKey.publicKey)).toBe(true)
    leafLifetime = 999
    await expect(
      verifyLeafCredential({
        credential: f.credential(),
        signaturePublicKey: f.device.writeKey.publicKey,
        deps,
      }),
    ).rejects.toMatchObject({ detail: 'lifetime-cap' })
    expect(await service.validateCredential(f.credential(), f.device.writeKey.publicKey)).toBe(
      false,
    )
    leafLifetime = 1000
    trustedGrantLifetime = 8999
    await expect(
      verifyLeafCredential({
        credential: f.credential(),
        signaturePublicKey: f.device.writeKey.publicKey,
        deps,
      }),
    ).rejects.toMatchObject({ detail: 'lifetime-cap' })
  })
})

test('rejects a forged signature claiming the trusted issuer', async () => {
  const f = await leafCapabilityFixture()
  const raw = f.rawChild(
    JSON.stringify({ ...f.childPayload, iss: f.trusted.id }),
    new Uint8Array(32).fill(41),
  )
  await expect(
    verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: f.credential(raw),
      signaturePublicKey: f.device.writeKey.publicKey,
    }),
  ).rejects.toMatchObject({
    detail: 'signature-invalid',
  })
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredential(f.credential(raw), f.device.writeKey.publicKey),
  ).toBe(false)
})

test('authenticates the parent even when the child issuer equals the subject', async () => {
  const f = await leafCapabilityFixture()
  const parent = f.rawChild(
    JSON.stringify({
      iss: f.controller.id,
      sub: f.controller.id,
      aud: f.controller.id,
      act: 'authenticate',
      res: 'kumiai/mls-leaf',
      iat: 1000,
      exp: 10000,
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.trusted.writeKey.publicKey }),
    }),
  )
  const raw = f.rawChild(
    JSON.stringify({ ...f.childPayload, iss: f.controller.id, capDigest: rememberToken(parent) }),
  )
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredential(f.credential(raw), f.device.writeKey.publicKey),
  ).toBe(false)
  await expect(
    verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: f.credential(raw),
      signaturePublicKey: f.device.writeKey.publicKey,
    }),
  ).rejects.toBeInstanceOf(Error)
})

test.each([
  { iat: undefined },
  { exp: undefined },
  { exp: 1000 },
  { iat: 2001 },
  { nbf: 2001 },
  { sub: 'did:key:foreign' },
  { cnf: { kid: 'bad-key' } },
  { act: 'manage', res: 'kumiai/devices' },
])('refuses malformed or inapplicable parent claims %j', async (parent) => {
  const f = await leafCapabilityFixture({ parent })
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredential(f.credential(), f.device.writeKey.publicKey),
  ).toBe(false)
})

test('the embedded controller head cannot deny a trusted issuer on its own', async () => {
  const f = await leafCapabilityFixture()
  const revoke = await revokeChain({
    seed: new Uint8Array(32).fill(31),
    profile: 0,
    did: f.controller.id,
    chain: [f.inception],
    subject: f.trusted.id,
  })
  const credential = f.credential()
  const parsed = JSON.parse(
    new TextDecoder().decode((credential as { identity: Uint8Array }).identity),
  )
  parsed.controller.head = fixtureHead([...fixtureChain(parsed.controller.head), revoke])
  const extended: Credential = {
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(JSON.stringify(parsed)),
  }
  await expect(
    verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: extended,
      signaturePublicKey: f.device.writeKey.publicKey,
    }),
  ).resolves.toBeUndefined()
  await expect(
    verifyLeafCredential({
      credential: extended,
      signaturePublicKey: f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        deviceDenySet: () => new Set([f.trusted.id]),
      },
    }),
  ).rejects.toMatchObject({ detail: 'denied-issuer' })
})

test('verifies direct and delegated grants under a rotated historical authority key', async () => {
  const f = await leafCapabilityFixture()
  const rotate = await rotateChain({
    seed: new Uint8Array(32).fill(31),
    profile: 0,
    did: f.controller.id,
    chain: [f.inception],
  })
  const direct = await f.controller.signToken({
    payload: { ...f.childPayload, capDigest: undefined },
  })
  for (const original of [
    f.credential(),
    makeMLSCredential({
      identity: await agent(41),
      controller: {
        id: f.controller.id,
        head: fixtureHead([f.inception]),
        capabilityDigest: rememberToken(stringifyToken(direct)),
      },
    }),
  ]) {
    const parsed = JSON.parse(
      new TextDecoder().decode((original as { identity: Uint8Array }).identity),
    )
    parsed.controller.head = fixtureHead([...fixtureChain(parsed.controller.head), rotate])
    const credential: Credential = {
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode(JSON.stringify(parsed)),
    }
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential,
        signaturePublicKey: f.device.writeKey.publicKey,
      }),
    ).resolves.toBeUndefined()
  }
})

test.each([{ act: 'manage' }, { aud: 'did:key:wrong-audience' }, { cnf: { kid: 'invalid' } }])(
  'capability entry failures require a new binding: %j',
  async (child) => {
    const fixture = await leafCapabilityFixture({ child })
    const { rejectionReason } = await import('../src/lifecycle.js')
    const error = await verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: fixture.credential(),
      signaturePublicKey: fixture.device.writeKey.publicKey,
    }).catch((error: unknown) => error)
    expect(rejectionReason(error)).toBe('binding')
  },
)

test('a bad capability signature requires a new binding', async () => {
  const fixture = await leafCapabilityFixture()
  const corrupted = fixture.rawChild(
    JSON.stringify({ ...fixture.childPayload, iss: fixture.trusted.id }),
    new Uint8Array(32).fill(41),
  )
  const { rejectionReason } = await import('../src/lifecycle.js')
  const error = await verifyLeafCredential({
    deps: {
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    },
    credential: fixture.credential(corrupted),
    signaturePublicKey: fixture.device.writeKey.publicKey,
  }).catch((error: unknown) => error)
  expect(rejectionReason(error)).toBe('binding')
})

async function memberLeafFixture() {
  const epoch = await buildEpoch({ members: 2, renewEvery: 4_000_000 })
  const [member, other] = epoch.members
  if (member == null || other == null) throw new Error('Missing members')
  const f = await leafCapabilityFixture()
  const payload = {
    ...f.childPayload,
    sub: epoch.did,
    capDigest: undefined,
    iat: 100,
    nbf: 100,
    exp: 200,
    mbr: { add: member.add, g: epoch.head.gen },
  }
  const capability = stringifyToken(
    await member.identity.signAuthorityToken({ payload: payload, embedLongForm: true }),
  )
  const binding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    capabilityDigest: rememberToken(capability),
  }
  const credential = makeMLSCredential({ identity: await agent(41), controller: binding })
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: epoch.did,
    log: epoch.log,
  })
  const removedLog = {
    chain: epoch.log.chain,
    events: [
      ...epoch.log.events,
      await createRemove({
        did: epoch.did,
        head: epoch.head,
        parents: await epochHeads({ did: epoch.did, log: epoch.log }),
        signer: { member: other },
        add: member.add,
      }),
    ],
  }
  const removed = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: epoch.did,
    log: removedLog,
  })
  const judging: JudgingContext = { registry, stage: 'full', mode: 'admit' }
  const verify = async (context: JudgingContext = judging, raw = capability) =>
    verifyLeafCredential({
      credential: makeMLSCredential({
        identity: await agent(41),
        controller: { ...binding, capabilityDigest: rememberToken(raw) },
      }),
      signaturePublicKey: f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => context,
      },
    })
  return {
    ...epoch,
    member,
    other,
    f,
    payload,
    capability,
    binding,
    credential,
    registry,
    removed,
    judging,
    verify,
  }
}

test('direct mbr leaf capability authenticates', async () => {
  const f = await memberLeafFixture()
  await expect(f.verify()).resolves.toBeUndefined()
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      judging: () => f.judging,
    }).validateCredential(f.credential, f.f.device.writeKey.publicKey),
  ).toBe(true)
})

test('direct mbr leaf refused when the issuer is not an effective member', async () => {
  const f = await memberLeafFixture()
  await expect(f.verify({ ...f.judging, registry: f.removed })).rejects.toMatchObject({
    detail: 'member-removed',
  })
})

test('mbr grant past the lease is refused', async () => {
  const f = await memberLeafFixture()
  const capability = stringifyToken(
    await f.member.identity.signAuthorityToken({
      payload: { ...f.payload, iat: 3_999_900, nbf: 3_999_900, exp: 4_000_001 },
      embedLongForm: true,
    }),
  )
  await expect(f.verify(f.judging, capability)).rejects.toMatchObject({
    detail: 'signature-invalid',
    cause: expect.objectContaining({
      message: expect.stringContaining('expires after the issuer'),
    }),
  })
})

test('admission refuses a removed member root whose own evidence still verifies', async () => {
  const f = await memberLeafFixture()
  const holderGrant = stringifyToken(
    await f.f.controller.signToken({ payload: { ...f.payload, mbr: undefined } }),
  )
  const parent = stringifyToken(
    await f.member.identity.signAuthorityToken({
      payload: {
        ...f.payload,
        aud: f.f.trusted.id,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.f.trusted.writeKey.publicKey }),
        exp: 1000,
      },
      embedLongForm: true,
    }),
  )
  const capability = stringifyToken(
    await f.f.trusted.signAuthorityToken({
      embedLongForm: true,
      payload: { ...f.payload, mbr: undefined, capDigest: rememberToken(parent) },
    }),
  )
  const credential = makeMLSCredential({
    identity: await agent(41),
    controller: {
      ...f.binding,
      capabilityDigest: rememberToken(capability),
      holderGrantDigest: rememberToken(holderGrant),
    },
  })
  const root = { kind: 'member' as const, did: f.member.did, add: f.member.add, gen: 0 }
  expect(await memberRootStatus({ registry: f.removed, controller: f.did, root })).toEqual({
    status: 'removed',
  })
  expect(
    f.removed.controllers.get(f.did)?.recordedLog?.events.some(({ event }) => event.t === 'rmv'),
  ).toBe(true)
  for (const mode of ['retain', 'rejudge'] as const) {
    await expect(
      verifyLeafCredential({
        credential,
        signaturePublicKey: f.f.device.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: f.removed, stage: 'full', mode }),
        },
      }),
    ).resolves.toBeUndefined()
  }
  await expect(
    verifyLeafCredential({
      credential,
      signaturePublicKey: f.f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry: f.removed, stage: 'full', mode: 'admit' }),
      },
    }),
  ).rejects.toMatchObject({ detail: 'member-removed' })
})

test('admit refuses on an unavailable registry', async () => {
  const f = await memberLeafFixture()
  await expect(f.verify({ ...f.judging, registry: registrySeed() })).rejects.toMatchObject({
    detail: 'member-unavailable',
  })
})

test('retain keeps an unchanged leaf on an unavailable registry', async () => {
  const f = await memberLeafFixture()
  await expect(
    f.verify({ registry: registrySeed(), stage: 'full', mode: 'retain' }),
  ).resolves.toBeUndefined()
})

test('rejudge refuses it', async () => {
  const f = await memberLeafFixture()
  await expect(
    f.verify({ registry: registrySeed(), stage: 'full', mode: 'rejudge' }),
  ).rejects.toMatchObject({ detail: 'member-unavailable' })
})

test('structural stage accepts an mbr leaf without a registry and refuses a tampered mbr signature', async () => {
  const f = await memberLeafFixture()
  const judging: JudgingContext = { stage: 'structural', mode: 'admit' }
  await expect(
    verifyLeafCredential({
      credential: f.credential,
      signaturePublicKey: f.f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => judging,
        deviceDenySet: () => {
          throw new Error('Structural verification read denials')
        },
      },
    }),
  ).resolves.toBeUndefined()
  await expect(f.verify(judging, `${f.capability}x`)).rejects.toMatchObject({
    detail: 'signature-invalid',
  })
})

test('standard group refuses a member-rooted leaf and an mbr manage capability', async () => {
  const f = await memberLeafFixture()
  const { group } = await pipelineGroup({ standard: true })
  const bundle = await rawBundle({ group, identity: await agent(41), binding: f.binding })
  await expect(
    validateEntry({
      judging: { tokens: fixtureLookup(), registry: group.registry, stage: 'full', mode: 'admit' },
      group,
      leaf: ownedLeaf(bundle.publicPackage.leafNode),
    }),
  ).rejects.toMatchObject({
    detail: 'controller-mismatch',
  })
  const { verifyManagementCapability } = await import('../src/engine/authentication.js')
  const capability = stringifyToken(
    await f.member.identity.signAuthorityToken({
      payload: { ...f.payload, act: 'manage', res: 'kumiai/devices' },
      embedLongForm: true,
    }),
  )
  expect(
    await verifyManagementCapability({
      resolveControllerChain: fixtureResolveControllerChain,
      capability: capability,
      head: fixtureHead(f.log.chain),
      controllerID: f.did,
      audience: f.f.device.id,
      leafKey: f.f.device.writeKey.publicKey,
    }),
  ).toBe(false)
})

test.each(['member-removed', 'member-unavailable', 'epoch-cap'] as const)(
  '%s requires a new binding',
  (reason) => {
    expect(rejectionReason(new LeafBindingError(reason))).toBe('binding')
  },
)

test('a parent active at leaf issuance may start after its own issuance', async () => {
  const f = await leafCapabilityFixture({ parent: { nbf: 2000 } })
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

test('standard group root grants ignore lifecycle floors in the default judging context', async () => {
  const f = await memberLeafFixture()
  const { group } = await pipelineGroup({ standard: true })
  const held = engineState(group).ratchetTree[0]
  if (held?.nodeType !== nodeTypes.leaf) throw new Error('Missing leaf')
  const projection = f.registry.controllers.get(f.did)
  if (projection == null) throw new Error('Missing projection')
  ;(group.registry.controllers as Map<string, ControllerProjection>).set(f.did, {
    ...projection,
    genFloor: 99,
    timeFloor: 1000,
  })
  const capability = stringifyToken(
    await f.f.controller.signToken({ payload: { ...f.payload, mbr: undefined } }),
  )
  const leaf = {
    ...held.leaf,
    credential: makeMLSCredential({
      identity: await agent(41),
      controller: { ...f.binding, capabilityDigest: rememberToken(capability) },
    }),
  }
  await expect(
    validateEntry({
      judging: { tokens: fixtureLookup(), registry: group.registry, stage: 'full', mode: 'admit' },
      group,
      leaf: ownedLeaf(leaf),
      previous: ownedLeaf(held.leaf),
    }),
  ).resolves.toBeUndefined()
})

test.each(['retain', 'rejudge'] as const)(
  '%s refuses an admitted credential after removal despite an unavailable survivor',
  async (mode) => {
    const f = await memberLeafFixture()
    const survivor = stringifyToken(
      await f.f.trusted.signAuthorityToken({
        embedLongForm: true,
        payload: { ...f.payload, mbr: { add: 'never-added', g: 0 } },
      }),
    )
    const projection = f.removed.controllers.get(f.did)
    if (projection?.recordedLog == null) throw new Error('Missing recorded log')
    const after = {
      ...f.removed,
      controllers: new Map([
        [f.did, { ...projection, survivorGrants: new Map([[f.f.device.id, survivor]]) }],
      ]),
    }
    const leaf = {
      did: f.f.device.id,
      binding: f.binding,
      leafKey: f.f.device.writeKey.publicKey,
      leafIndex: 1,
    }
    const claims = await claimsFor({
      controller: f.did,
      recorded: f.log,
      merged: projection.recordedLog,
      genFloor: 0,
    })
    expect(claims).toHaveLength(1)
    for (const claim of claims)
      await effectOf({ controller: f.did, log: projection.recordedLog, claim, genFloor: 0 })
    await expect(
      verifyLeafCredential({
        credential: f.credential,
        signaturePublicKey: leaf.leafKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => f.judging,
        },
      }),
    ).resolves.toBeUndefined()
    await expect(
      verifyLeafCredential({
        credential: f.credential,
        signaturePublicKey: leaf.leafKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: after, stage: 'full', mode }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    expect(
      await effectiveAuthorityOf({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        leaf,
        registry: after,
        controller: f.did,
      }),
    ).toEqual({
      status: 'removed',
    })
    expect(
      await cascadeOf({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        leaves: [leaf],
        claims,
        before: f.registry,
        after,
        controller: f.did,
      }),
    ).toEqual({
      revoked: [],
      removed: [{ did: leaf.did, cascadedFrom: f.member.identity.id }],
      removeLeafIndices: [1],
    })
  },
)

test.each(['retain', 'rejudge'] as const)(
  '%s refuses a removed primary even when the carried prefix is ahead',
  async (mode) => {
    const f = await memberLeafFixture()
    const rotation = await createRotate({
      seed: f.seed,
      profile: 0,
      did: f.did,
      prior: f.inception.event,
      state: f.head,
      snapshot: snapshotOf({ state: f.head }),
      seal: 'unrecorded',
    })
    const binding = { ...f.binding, head: fixtureHead([f.inception, rotation]) }
    await expect(
      verifyLeafCredential({
        credential: makeMLSCredential({ identity: await agent(41), controller: binding }),
        signaturePublicKey: f.f.device.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: f.removed, stage: 'full', mode }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
    expect(
      await effectiveAuthorityOf({
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup(),
        leaf: { did: f.f.device.id, binding, leafKey: f.f.device.writeKey.publicKey },
        registry: f.removed,
        controller: f.did,
      }),
    ).toEqual({ status: 'removed' })
  },
)

test('authentication refuses a saturated recorded log with a caller-provided deny set', async () => {
  const f = await memberLeafFixture()
  const projection = f.registry.controllers.get(f.did)
  if (projection == null) throw new Error('Missing projection')
  const registry = {
    ...f.registry,
    controllers: new Map([[f.did, { ...projection, recordedLog: await saturatedLog() }]]),
  }
  const capability = stringifyToken(
    await f.f.controller.signToken({ payload: { ...f.payload, mbr: undefined } }),
  )
  await expect(
    verifyLeafCredential({
      credential: makeMLSCredential({
        identity: await agent(41),
        controller: { ...f.binding, capabilityDigest: rememberToken(capability) },
      }),
      signaturePublicKey: f.f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        crypto: createNapiCrypto(),
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => ({ registry, stage: 'full', mode: 'admit' }),
        deviceDenySet: () => new Set(),
      },
    }),
  ).rejects.toMatchObject({
    detail: 'signature-invalid',
    cause: { message: expect.stringContaining(EPOCH_SATURATED) },
  })
})

test.each(['admit', 'retain', 'rejudge'] as const)(
  'standard group authentication refuses a member-rooted leaf in %s',
  async (mode) => {
    const f = await memberLeafFixture()
    const { group } = await pipelineGroup({ standard: true })
    const holder = deviceDenyHolderFor(engineContext(group) as EngineContext)
    if (holder == null) throw new Error('Missing deny holder')
    holder.judging = () => ({ stage: 'full', mode })
    expect(
      await acceptsCredential(engineContext(group).authService, {
        credential: f.credential,
        signaturePublicKey: f.f.device.writeKey.publicKey,
      }),
    ).toBe(false)
    await expect(
      verifyLeafCredential({
        credential: f.credential,
        signaturePublicKey: f.f.device.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: holder.judging,
        },
      }),
    ).rejects.toMatchObject({ detail: 'controller-mismatch' })
  },
)

test.each(['retain', 'rejudge'] as const)(
  '%s refuses a removed primary without a substitute',
  async (mode) => {
    const f = await memberLeafFixture()
    await expect(f.verify({ registry: f.removed, stage: 'full', mode })).rejects.toMatchObject({
      detail: 'member-removed',
    })
  },
)

test.each(['retain', 'rejudge'] as const)(
  '%s refuses holder and survivor substitutes bound to another leaf',
  async (mode) => {
    const f = await memberLeafFixture()
    const parent = stringifyToken(
      await f.member.identity.signAuthorityToken({
        payload: {
          ...f.payload,
          aud: f.f.trusted.id,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.f.trusted.writeKey.publicKey }),
          exp: 1000,
        },
        embedLongForm: true,
      }),
    )
    const capability = stringifyToken(
      await f.f.trusted.signAuthorityToken({
        embedLongForm: true,
        payload: { ...f.payload, mbr: undefined, capDigest: rememberToken(parent) },
      }),
    )
    const projection = f.removed.controllers.get(f.did)
    if (projection == null) throw new Error('Missing projection')
    for (const field of ['aud', 'cnf'] as const) {
      const substitute = stringifyToken(
        await f.other.identity.signAuthorityToken({
          payload: {
            ...f.payload,
            mbr: { add: f.other.add, g: 0 },
            [field]:
              field === 'aud'
                ? f.f.trusted.id
                : audienceConfirmation({ alg: 'EdDSA', publicKey: f.f.trusted.writeKey.publicKey }),
          },
          embedLongForm: true,
        }),
      )
      await expect(
        verifyLeafCredential({
          credential: makeMLSCredential({
            identity: await agent(41),
            controller: {
              ...f.binding,
              capabilityDigest: rememberToken(capability),
              holderGrantDigest: rememberToken(substitute),
            },
          }),
          signaturePublicKey: f.f.device.writeKey.publicKey,
          deps: {
            directGrantsOnly: () => false,
            resolveControllerChain: fixtureResolveControllerChain,
            tokens: fixtureLookup,
            judging: () => ({ registry: f.removed, stage: 'full', mode }),
          },
        }),
      ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
      const registry = {
        ...f.removed,
        controllers: new Map([
          [f.did, { ...projection, survivorGrants: new Map([[f.f.device.id, substitute]]) }],
        ]),
      }
      await expect(f.verify({ registry, stage: 'full', mode })).rejects.toMatchObject({
        detail: 'member-removed',
      })
    }
  },
)

test.each(['retain', 'rejudge'] as const)(
  '%s verifies the full signature of an effective survivor substitute',
  async (mode) => {
    const f = await memberLeafFixture()
    const survivor = stringifyToken(
      await f.other.identity.signAuthorityToken({
        payload: {
          ...f.payload,
          mbr: { add: f.other.add, g: 0 },
        },
        embedLongForm: true,
      }),
    )
    const projection = f.removed.controllers.get(f.did)
    if (projection == null) throw new Error('Missing projection')
    const registry = {
      ...f.removed,
      controllers: new Map([
        [f.did, { ...projection, survivorGrants: new Map([[f.f.device.id, `${survivor}x`]]) }],
      ]),
    }
    await expect(f.verify({ registry, stage: 'full', mode })).rejects.toMatchObject({
      detail: 'holder-evidence-mismatch',
    })
  },
)

async function membershipFixture() {
  const f = await memberLeafFixture()
  const binding: ControllerBinding = {
    id: f.did,
    head: fixtureHead(f.log.chain),
    member: { add: f.member.add, g: f.head.gen },
    iat: 100,
  }
  const verify = (judging: JudgingContext = f.judging, candidate = binding) =>
    verifyLeafCredential({
      credential: makeMLSCredential({ identity: f.member.identity, controller: candidate }),
      signaturePublicKey: f.member.identity.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => judging,
      },
    })
  return { ...f, binding, verify }
}

test('membership leaf authenticates when the signature key equals the pin', async () => {
  const f = await membershipFixture()
  await expect(f.verify()).resolves.toBeUndefined()
  await expect(
    verifyLeafCredential({
      credential: makeMLSCredential({ identity: f.member.identity, controller: f.binding }),
      signaturePublicKey: f.other.identity.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
        judging: () => f.judging,
      },
    }),
  ).rejects.toMatchObject({ detail: 'identity-change' })
})

test.each(['admit', 'retain', 'rejudge'] as const)(
  "%s refuses a membership leaf naming another member's effective incarnation",
  async (mode) => {
    const f = await membershipFixture()
    await expect(
      f.verify({ ...f.judging, mode }, { ...f.binding, member: { add: f.other.add, g: 0 } }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
  },
)

test.each(['admit', 'retain', 'rejudge'] as const)(
  "%s refuses a membership leaf naming another member's removed incarnation",
  async (mode) => {
    const f = await membershipFixture()
    await expect(
      verifyLeafCredential({
        credential: makeMLSCredential({ identity: f.other.identity, controller: f.binding }),
        signaturePublicKey: f.other.identity.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => ({ registry: f.removed, stage: 'full', mode }),
        },
      }),
    ).rejects.toMatchObject({ detail: 'member-removed' })
  },
)

test.each(['admit', 'retain', 'rejudge'] as const)(
  '%s treats an unknown membership add ending in a resolver refusal as unavailable',
  async (mode) => {
    const f = await membershipFixture()
    const verdict = f.verify(
      { ...f.judging, mode },
      { ...f.binding, member: { add: 'unknown is another DID', g: 0 } },
    )
    if (mode === 'retain') await expect(verdict).resolves.toBeUndefined()
    else await expect(verdict).rejects.toMatchObject({ detail: 'member-unavailable' })
  },
)

test.each(['admit', 'retain', 'rejudge'] as const)(
  '%s refuses a membership leaf using a non-authentication key',
  async (mode) => {
    const f = await buildEpoch({ members: 0 })
    const identity = await createFixtureIdentity({ writeSeed: new Uint8Array(32).fill(71) })
    const alternateKey = identity.keys[1]
    if (alternateKey == null) throw new Error('Missing alternate key')
    const member = identity
    const longForm = identity.longForm
    const add = await createAdd({
      seed: f.seed,
      profile: 0,
      did: f.did,
      head: f.head,
      parents: await epochHeads({ did: f.did, log: f.log }),
      member: {
        did: longForm,
        key: encodePublicKey({ publicKey: identity.writeKey.publicKey, alg: 'EdDSA' }),
        lease: 1000,
      },
    })
    const registry = await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: { ...f.log, events: [add] },
    })
    const binding: ControllerBinding = {
      id: f.did,
      head: fixtureHead(f.log.chain),
      member: { add: digestOf(add.event), g: 0 },
      iat: 100,
    }
    const credential = makeMLSCredential({ identity: member, controller: binding })
    const deps = {
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      judging: (): JudgingContext => ({ registry, stage: 'full', mode }),
    }
    await expect(
      verifyLeafCredential({ credential, signaturePublicKey: identity.writeKey.publicKey, deps }),
    ).resolves.toBeUndefined()
    await expect(
      verifyLeafCredential({ credential, signaturePublicKey: alternateKey.publicKey, deps }),
    ).rejects.toMatchObject({ detail: 'identity-change' })
  },
)

test('membership leaf refused for a removed incarnation', async () => {
  const f = await membershipFixture()
  for (const mode of ['admit', 'retain', 'rejudge'] as const)
    await expect(f.verify({ registry: f.removed, stage: 'full', mode })).rejects.toMatchObject({
      detail: 'member-removed',
    })
})

test('membership authority follows the judging mode when unavailable', async () => {
  const f = await membershipFixture()
  for (const registry of [registrySeed(), await saturatedRegistry()]) {
    await expect(f.verify({ registry, stage: 'full', mode: 'retain' })).resolves.toBeUndefined()
    for (const mode of ['admit', 'rejudge'] as const)
      await expect(f.verify({ registry, stage: 'full', mode })).rejects.toMatchObject({
        detail: 'member-unavailable',
      })
  }
  await expect(f.verify({ stage: 'structural', mode: 'admit' })).resolves.toBeUndefined()
  await expect(f.verify({ stage: 'full', mode: 'admit' })).rejects.toMatchObject({
    detail: 'controller-mismatch',
  })
  for (const mode of ['retain', 'rejudge'] as const) {
    const registry = await registryForLog({
      resolveControllerChain: fixtureResolveControllerChain,
      controller: f.did,
      log: f.log,
    })
    const projection = registry.controllers.get(normalizeDID(f.did))
    if (projection == null) throw new Error('Missing projection')
    ;(registry.controllers as Map<string, ControllerProjection>).set(f.did, {
      ...projection,
      genFloor: 1,
    })
    await expect(f.verify({ registry, stage: 'full', mode })).rejects.toMatchObject({
      detail: 'generation-floor',
    })
  }
}, 120_000)

test('standard group refuses a membership binding', async () => {
  const f = await membershipFixture()
  const { group } = await pipelineGroup({ standard: true })
  const bundle = await rawBundle({ group, identity: f.member.identity, binding: f.binding })
  await expect(
    validateEntry({
      judging: { tokens: fixtureLookup(), registry: group.registry, stage: 'full', mode: 'admit' },
      group,
      leaf: ownedLeaf(bundle.publicPackage.leafNode),
    }),
  ).rejects.toMatchObject({
    detail: 'controller-mismatch',
  })
})

test.each(['retain', 'rejudge'] as const)(
  '%s authentication refuses a membership leaf when the group anchor names no controller',
  async (mode) => {
    const f = await membershipFixture()
    const { group } = await pipelineGroup({ standard: true })
    expect(group.anchor.controller).toBeUndefined()
    const holder = deviceDenyHolderFor(engineContext(group) as EngineContext)
    if (holder?.judging == null) throw new Error('Missing judging context')
    const judging = { ...holder.judging(), mode }
    holder.judging = () => judging
    const credential = makeMLSCredential({ identity: f.member.identity, controller: f.binding })
    await expect(
      verifyLeafCredential({
        credential,
        signaturePublicKey: f.member.identity.writeKey.publicKey,
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
          judging: () => judging,
        },
      }),
    ).rejects.toMatchObject({ detail: 'controller-mismatch' })
    await expect(
      acceptsCredential(engineContext(group).authService, {
        credential,
        signaturePublicKey: f.member.identity.writeKey.publicKey,
      }),
    ).resolves.toBe(false)
  },
)

test('delegated leaf resolves distinct parent and holder grants by digest', async () => {
  const f = await leafCapabilityFixture()
  const credential = f.credential()
  if (!('identity' in credential)) throw new Error('Expected basic credential')
  const { parseMLSCredentialIdentity } = await import('../src/credential.js')
  const { capabilityDigest } = await import('@kokuin/capability')
  const binding = parseMLSCredentialIdentity(credential.identity).controller
  if (binding?.capabilityDigest == null || binding.holderGrantDigest == null)
    throw new Error('Missing binding')
  const lookup = fixtureLookup()
  expect(binding.holderGrantDigest).not.toBe(capabilityDigest(f.parent))
  const verify = (tokens: typeof lookup) =>
    verifyLeafCredential({
      credential,
      signaturePublicKey: f.device.writeKey.publicKey,
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: () => tokens,
      },
    })
  await expect(verify(lookup)).resolves.toBeUndefined()
  const held = new Map(lookup.held)
  held.delete(capabilityDigest(f.parent))
  await expect(verify({ held, carried: new Map() })).rejects.toMatchObject({
    detail: 'capability-missing',
  })
  const holder = lookup.held.get(binding.holderGrantDigest)
  if (holder == null) throw new Error('Missing holder')
  await expect(
    verify({ held, carried: new Map([[capabilityDigest(f.parent), holder]]) }),
  ).rejects.toMatchObject({ detail: 'capability-invalid' })
  const leaf = held.get(binding.capabilityDigest)
  if (leaf == null) throw new Error('Missing leaf')
  held.delete(binding.capabilityDigest)
  await expect(
    verify({ held, carried: new Map([[binding.capabilityDigest, `${leaf.slice(0, -1)}!`]]) }),
  ).rejects.toMatchObject({ detail: 'capability-invalid' })
})
