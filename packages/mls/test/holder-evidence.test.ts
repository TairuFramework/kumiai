import { audienceConfirmation, checkCapability } from '@kokuin/capability'
import { createControllerIdentity } from '@kokuin/controller'
import { stringifyToken } from '@kokuin/token'
import { defaultCredentialTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { mintLeafCapability, mintTrustedGrant, readCapability } from '../src/capability.js'
import { asControllerLog } from '../src/controller-log.js'
import type { ControllerBinding } from '../src/credential.js'
import { createRegistryControllerResolver } from '../src/embedded-resolver.js'
import {
  type DIDAuthenticationDependencies,
  type JudgingContext,
  verifyLeafCredential,
} from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import { LeafBindingError } from '../src/errors.js'
import {
  CommitRejectedError,
  commitInvite,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  renewLeaf,
  revokeWithProof,
} from '../src/index.js'
import { registryForLog, registrySeed } from '../src/registry.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  fixtureToken,
  rememberRawToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { buildEpoch } from './fixtures/controller-epoch.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import { publicPackageBytes } from './fixtures/engine.js'
import { leafCapabilityFixture } from './fixtures/leaf-capability.js'
import { controllerSeed, inception } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  controllerID,
  lowLevelExternal,
  pipelineGroup,
  rawAdd,
  rawBundle,
  rawCommit,
  timedBinding,
  welcomeBoundary,
} from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.restoreAllMocks())

async function fixture() {
  vi.spyOn(Date, 'now').mockReturnValue(150000)
  const { group, identity } = await pipelineGroup()
  const holder = await agent(61)
  const device = await agent(62)
  const parent = await timedBinding({ identity: holder, iat: 100, exp: 1000 })
  const binding = await timedBinding({
    identity: device,
    issuer: holder,
    parent: fixtureToken(parent.capabilityDigest),
    iat: 110,
    exp: 200,
  })
  delete binding.holderGrantDigest
  const grant = await timedBinding({ identity: device, iat: 100, exp: 1000 })
  if (grant.capabilityDigest == null) throw new Error('Missing holder grant')
  const evidenced: ControllerBinding & { holderGrantDigest: string } = {
    ...binding,
    holderGrantDigest: grant.capabilityDigest,
  }
  return { group, identity, holder, device, binding, evidenced }
}

test.each(['build', 'receipt', 'Welcome'] as const)(
  'freshKeyMintedByTrustedGrantRefused: %s',
  async (path) => {
    const f = await fixture()
    if (path === 'build') {
      const bundle = await rawBundle({ group: f.group, identity: f.device, binding: f.binding })
      const { invite } = await createInvite({
        group: f.group,
        identity: f.identity,
        recipientDID: f.device.id,
      })
      await expect(
        commitInvite({
          identity: identityForGroup(f.group),
          now: Date.now,
          group: f.group,
          keyPackage: publicPackageBytes(bundle.publicPackage),
          invite,
        }).then(() => undefined),
      ).rejects.toMatchObject({
        detail: 'missing-holder-evidence',
      })
    } else if (path === 'receipt') {
      const forged = await rawAdd({ group: f.group, identity: f.device, binding: f.binding })
      await expect(
        f.group.processMessage({
          resolveCarriedTokens: async () => fixtureCarriedTokens(forged.message),
          message: forged.message,
        }),
      ).rejects.toMatchObject({
        detail: 'binding',
        cause: { detail: 'missing-holder-evidence' },
      })
      expect(f.group.listMembers()).toHaveLength(1)
    } else {
      const boundary = await welcomeBoundary({
        group: f.group,
        identity: f.device,
        binding: f.binding,
      })
      await expect(boundary.process()).rejects.toMatchObject({ detail: 'missing-holder-evidence' })
    }
  },
)

test('boundDeviceRenewedByPeerAccepted', async () => {
  const f = await fixture()
  const bundle = await createKeyPackageBundle(
    fixtureOptions({
      now: Date.now,
      identity: f.device,
      controller: f.evidenced,
    }),
  )
  const { invite } = await createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: f.device.id,
  })
  const added = await commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: f.device,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: { ...bundle, ownerDID: f.device.id },
  })
  expect(joined.bindingOfDID(f.device.id)).toMatchObject({
    holderGrantDigest: f.evidenced.holderGrantDigest,
  })
  expect(added.newGroup.bindingOfDID(f.device.id)).toMatchObject({
    holderGrantDigest: f.evidenced.holderGrantDigest,
  })
  const updatedBinding = {
    ...(await timedBinding({
      identity: f.device,
      issuer: f.holder,
      parent: fixtureToken(
        (
          await timedBinding({ identity: f.holder, iat: 100, exp: 1000 })
        ).capabilityDigest,
      ),
      iat: 120,
      exp: 250,
    })),
    holderGrantDigest: f.evidenced.holderGrantDigest,
  }
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(joined),
      now: Date.now,
      group: joined,
      binding: updatedBinding,
    }),
  )
  await added.newGroup.processMessage({
    resolveCarriedTokens: async () => renewed.carriedTokens,
    message: renewed.commitMessage,
  })
  expect(added.newGroup.bindingOfDID(f.device.id)).toMatchObject({
    capabilityDigest: updatedBinding.capabilityDigest,
    holderGrantDigest: f.evidenced.holderGrantDigest,
  })
  expect(renewed.newGroup.bindingOfDID(f.device.id)).toMatchObject({
    holderGrantDigest: f.evidenced.holderGrantDigest,
  })
})

test.each(['aud', 'cnf'] as const)('holderGrantMustNameLeafKey: %s', async (claim) => {
  const f = await fixture()
  const controller = await createControllerIdentity({
    seed: controllerSeed,
    profile: 0,
    log: asControllerLog([inception]),
  })
  const holderGrant = stringifyToken(
    await controller.signToken({
      payload: {
        sub: controllerID,
        aud: claim === 'aud' ? f.holder.id : f.device.id,
        act: 'authenticate',
        res: 'kumiai/mls-leaf',
        iat: 100,
        exp: 1000,
        cnf: audienceConfirmation({
          alg: 'EdDSA',
          publicKey: claim === 'cnf' ? f.holder.writeKey.publicKey : f.device.writeKey.publicKey,
        }),
      },
    }),
  )
  await expect(
    verifyLeafCredential({
      deps: {
        directGrantsOnly: () => false,
        resolveControllerChain: fixtureResolveControllerChain,
        tokens: fixtureLookup,
      },
      credential: makeMLSCredential({
        identity: f.device,
        controller: { ...f.evidenced, holderGrantDigest: rememberToken(holderGrant) },
      }),
      signaturePublicKey: f.device.writeKey.publicKey,
    }),
  ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
})

test('deniedHolderGrantRefused', async () => {
  const f = await fixture()
  const revoke = await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: [inception],
    subject: f.device.id,
  })
  const revoked = await revokeWithProof({
    identity: identityForGroup(f.group),
    group: f.group,
    deny: [f.device.id],
    log: asControllerLog([inception, revoke]),
  })
  if (revoked.status !== 'built') throw new Error(`Revocation was not built: ${revoked.status}`)
  const group = revoked.result.newGroup
  expect(group.currentDenySet().has(f.device.id)).toBe(true)
  expect(group.currentDenySet().has(f.holder.id)).toBe(false)
  const bundle = await rawBundle({ group, identity: f.device, binding: f.evidenced })
  const { invite } = await createInvite({ group, identity: f.identity, recipientDID: f.device.id })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    }),
  ).rejects.toMatchObject({
    detail: 'denied-id',
  })
})

test('directCLeafUnchanged', async () => {
  const f = await fixture()
  const binding = await timedBinding({ identity: f.device, iat: 100, exp: 200 })
  const credential = makeMLSCredential({ identity: f.device, controller: binding })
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
  expect(credential.credentialType).toBe(defaultCredentialTypes.basic)
})

test.each(['signature', 'issuer', 'subject', 'chain', 'permission', 'lifetime'] as const)(
  'invalid holder evidence refused: %s',
  async (fault) => {
    const f = await fixture()
    const controller = await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: asControllerLog([inception]),
    })
    const payload = {
      sub: fault === 'subject' ? f.holder.id : controllerID,
      aud: f.device.id,
      act: fault === 'permission' ? 'manage' : 'authenticate',
      res: 'kumiai/mls-leaf',
      iat: 100,
      exp: fault === 'lifetime' ? 31_536_101 : 1000,
      cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.device.writeKey.publicKey }),
      ...(fault === 'chain' ? { capDigest: rememberToken(f.evidenced.holderGrantDigest) } : {}),
    }
    const signer = fault === 'issuer' ? f.holder : controller
    let holderGrant = stringifyToken(await signer.signToken({ payload: payload }))
    if (fault === 'signature') {
      const forged = await f.holder.signAuthorityToken({ embedLongForm: true, payload: payload })
      holderGrant = `${holderGrant.slice(0, holderGrant.lastIndexOf('.') + 1)}${forged.signature}`
    }
    await expect(
      verifyLeafCredential({
        deps: {
          directGrantsOnly: () => false,
          resolveControllerChain: fixtureResolveControllerChain,
          tokens: fixtureLookup,
        },
        credential: makeMLSCredential({
          identity: f.device,
          controller: { ...f.evidenced, holderGrantDigest: rememberToken(holderGrant) },
        }),
        signaturePublicKey: f.device.writeKey.publicKey,
      }),
    ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  },
)

test('missing evidence refused on a forged update', async () => {
  const f = await fixture()
  const replacement = await timedBinding({
    identity: f.identity,
    issuer: f.holder,
    parent: fixtureToken(
      (await timedBinding({ identity: f.holder, iat: 100, exp: 1000 })).capabilityDigest,
    ),
    iat: 110,
    exp: 200,
  })
  delete replacement.holderGrantDigest
  const forged = await rawCommit({ group: f.group, binding: replacement })
  const processing = f.group.processMessage({
    resolveCarriedTokens: async () =>
      fixtureCarriedTokens(encode(mlsMessageEncoder, forged.commit)),
    message: encode(mlsMessageEncoder, forged.commit),
  })
  await expect(processing).rejects.toMatchObject({
    detail: 'binding',
    cause: { detail: 'missing-holder-evidence' },
  })
  await expect(processing).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
  expect(f.group.listMembers()).toHaveLength(1)
})

test('public key package builder refuses missing evidence', async () => {
  const f = await fixture()
  await expect(
    createKeyPackageBundle(
      fixtureOptions({ now: Date.now, identity: f.device, controller: f.binding }),
    ).then(() => undefined),
  ).rejects.toMatchObject({
    detail: 'missing-holder-evidence',
  })
})

test('external replacement refuses missing evidence', async () => {
  const f = await fixture()
  const bundle = await rawBundle({ group: f.group, identity: f.device, binding: f.evidenced })
  const { invite } = await createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: f.device.id,
  })
  const { newGroup: author } = await commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const replacement = await timedBinding({
    identity: f.identity,
    issuer: f.holder,
    parent: fixtureToken(
      (await timedBinding({ identity: f.holder, iat: 100, exp: 1000 })).capabilityDigest,
    ),
    iat: 110,
    exp: 200,
  })
  delete replacement.holderGrantDigest
  const message = await lowLevelExternal({
    group: author,
    identity: f.identity,
    binding: replacement,
  })
  const processing = author.processMessage({ message })
  await expect(processing).rejects.toMatchObject({
    detail: 'binding',
    cause: { detail: 'missing-holder-evidence' },
  })
  await expect(processing).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
})

test.each(
  ['key-package build', 'Add build', 'Add receipt', 'Welcome'].flatMap((path) =>
    [
      { validity: 'expired', iat: 10, exp: 50 },
      { validity: 'expires at leaf issuance', iat: 10, exp: 110 },
      { validity: 'issued after leaf', iat: 111, exp: 1000 },
    ].map((grant) => ({ path, ...grant })),
  ),
)('expiredHolderGrantRefused: $validity / $path', async ({ path, iat, exp }) => {
  const f = await fixture()
  const grant = await timedBinding({ identity: f.device, iat, exp })
  const binding = { ...f.binding, holderGrantDigest: grant.capabilityDigest }
  if (path === 'key-package build') {
    await expect(
      createKeyPackageBundle(
        fixtureOptions({ now: Date.now, identity: f.device, controller: binding }),
      ).then(() => undefined),
    ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  } else if (path === 'Add build') {
    const bundle = await rawBundle({ group: f.group, identity: f.device, binding })
    const { invite } = await createInvite({
      group: f.group,
      identity: f.identity,
      recipientDID: f.device.id,
    })
    await expect(
      commitInvite({
        identity: identityForGroup(f.group),
        now: Date.now,
        group: f.group,
        keyPackage: publicPackageBytes(bundle.publicPackage),
        invite,
      }).then(() => undefined),
    ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  } else if (path === 'Add receipt') {
    const forged = await rawAdd({ group: f.group, identity: f.device, binding })
    const processing = f.group.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(forged.message),
      message: forged.message,
    })
    await expect(processing).rejects.toMatchObject({
      detail: 'binding',
      cause: { detail: 'holder-evidence-mismatch' },
    })
    await expect(processing).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
    expect(f.group.listMembers()).toHaveLength(1)
  } else {
    const boundary = await welcomeBoundary({ group: f.group, identity: f.device, binding })
    await expect(boundary.process()).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  }
})

test.each([
  { iat: 110, exp: 111 },
  { iat: 10, exp: 111 },
])('holder grant valid at leaf issuance accepted: $iat/$exp', async ({ iat, exp }) => {
  const f = await fixture()
  const grant = await timedBinding({ identity: f.device, iat, exp })
  await expect(
    createKeyPackageBundle(
      fixtureOptions({
        now: Date.now,
        identity: f.device,
        controller: { ...f.binding, holderGrantDigest: grant.capabilityDigest },
      }),
    ),
  ).resolves.toBeDefined()
})

test.each(['key-package build', 'Add receipt'] as const)(
  'holder grant not yet active at leaf issuance refused: %s',
  async (path) => {
    const f = await fixture()
    const controller = await createControllerIdentity({
      seed: controllerSeed,
      profile: 0,
      log: asControllerLog([inception]),
    })
    const holderGrant = stringifyToken(
      await controller.signToken({
        payload: {
          sub: controllerID,
          aud: f.device.id,
          act: 'authenticate',
          res: 'kumiai/mls-leaf',
          iat: 100,
          nbf: 120,
          exp: 1000,
          cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.device.writeKey.publicKey }),
        },
      }),
    )
    const binding = { ...f.binding, holderGrantDigest: rememberToken(holderGrant) }
    if (path === 'key-package build') {
      const building = createKeyPackageBundle(
        fixtureOptions({
          now: Date.now,
          identity: f.device,
          controller: binding,
        }),
      )
      await expect(building).rejects.toBeInstanceOf(LeafBindingError)
      await expect(building).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
      await expect(building).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
      await expect(building).rejects.toMatchObject({
        cause: { detail: 'holder-evidence-mismatch' },
      })
    } else {
      const forged = await rawAdd({ group: f.group, identity: f.device, binding })
      const processing = f.group.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(forged.message),
        message: forged.message,
      })
      await expect(processing).rejects.toBeInstanceOf(CommitRejectedError)
      await expect(processing).rejects.toMatchObject({
        detail: 'binding',
        cause: { detail: 'holder-evidence-mismatch' },
      })
      await expect(processing).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
      await expect(processing).rejects.toHaveProperty('cause.cause', expect.any(LeafBindingError))
      await expect(processing).rejects.toMatchObject({
        cause: { cause: { detail: 'holder-evidence-mismatch' } },
      })
      expect(f.group.listMembers()).toHaveLength(1)
    }
  },
)

test('expired holder grant refused on renewal', async () => {
  const f = await fixture()
  const grant = await timedBinding({ identity: f.identity, iat: 10, exp: 50 })
  const binding = {
    ...(await timedBinding({
      identity: f.identity,
      issuer: f.holder,
      parent: fixtureToken(
        (
          await timedBinding({ identity: f.holder, iat: 100, exp: 1000 })
        ).capabilityDigest,
      ),
      iat: 110,
      exp: 200,
    })),
    holderGrantDigest: grant.capabilityDigest,
  }
  const epoch = f.group.epoch
  const renewing = renewLeaf(
    fixtureOptions({ identity: identityForGroup(f.group), now: Date.now, group: f.group, binding }),
  )
  await expect(renewing).rejects.toBeInstanceOf(LeafBindingError)
  await expect(renewing).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  expect(f.group.epoch).toBe(epoch)
})

test('expired holder grant refused on external replacement', async () => {
  const f = await fixture()
  const bundle = await rawBundle({ group: f.group, identity: f.device, binding: f.evidenced })
  const { invite } = await createInvite({
    group: f.group,
    identity: f.identity,
    recipientDID: f.device.id,
  })
  const { newGroup: author } = await commitInvite({
    identity: identityForGroup(f.group),
    now: Date.now,
    group: f.group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const grant = await timedBinding({ identity: f.identity, iat: 10, exp: 50 })
  const binding = {
    ...(await timedBinding({
      identity: f.identity,
      issuer: f.holder,
      parent: fixtureToken(
        (
          await timedBinding({ identity: f.holder, iat: 100, exp: 1000 })
        ).capabilityDigest,
      ),
      iat: 110,
      exp: 200,
    })),
    holderGrantDigest: grant.capabilityDigest,
  }
  const message = await lowLevelExternal({ group: author, identity: f.identity, binding })
  const epoch = author.epoch
  const processing = author.processMessage({ message })
  await expect(processing).rejects.toBeInstanceOf(CommitRejectedError)
  await expect(processing).rejects.toMatchObject({
    detail: 'binding',
    cause: { detail: 'holder-evidence-mismatch' },
  })
  await expect(processing).rejects.toHaveProperty('cause', expect.any(LeafBindingError))
  expect(author.epoch).toBe(epoch)
})

async function memberHolderFixture() {
  const epoch = await buildEpoch({ members: 1, renewEvery: 4_000_000 })
  const member = epoch.members[0]
  if (member == null) throw new Error('Missing member')
  const f = await leafCapabilityFixture()
  const payload = {
    ...f.childPayload,
    sub: epoch.did,
    iat: 100,
    nbf: 100,
    exp: 2_592_100,
    capDigest: undefined,
    mbr: { add: member.add, g: 0 },
  }
  const parent = stringifyToken(
    await member.identity.signAuthorityToken({
      payload: {
        ...payload,
        aud: f.trusted.id,
        cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: f.trusted.writeKey.publicKey }),
      },
      embedLongForm: true,
    }),
  )
  const holderGrant = stringifyToken(
    await member.identity.signAuthorityToken({ payload: payload, embedLongForm: true }),
  )
  const leafPayload = {
    ...payload,
    mbr: undefined,
    iat: 200,
    nbf: 200,
    exp: 3800,
    capDigest: rememberToken(parent),
  }
  const capability = stringifyToken(
    await f.trusted.signAuthorityToken({ embedLongForm: true, payload: leafPayload }),
  )
  const binding = {
    id: epoch.did,
    head: fixtureHead(epoch.log.chain),
    capabilityDigest: rememberToken(capability),
    holderGrantDigest: rememberToken(holderGrant),
  }
  const registry = await registryForLog({
    resolveControllerChain: fixtureResolveControllerChain,
    controller: epoch.did,
    log: epoch.log,
  })
  const deps: DIDAuthenticationDependencies = {
    directGrantsOnly: () => false,
    resolveControllerChain: fixtureResolveControllerChain,
    tokens: fixtureLookup,
    judging: () => ({ registry, stage: 'full' as const, mode: 'admit' as const }),
    leafLifetime: () => 3600,
    trustedGrantLifetime: () => 2_592_000,
  }
  const verify = async (overrides = {}, dependencies = deps) =>
    verifyLeafCredential({
      credential: makeMLSCredential({
        identity: await agent(41),
        controller: { ...binding, ...overrides },
      }),
      signaturePublicKey: f.device.writeKey.publicKey,
      deps: dependencies,
    })
  return { ...epoch, member, f, parent, holderGrant, leafPayload, binding, registry, deps, verify }
}

test('holder grant minted by a member authenticates a chained leaf', async () => {
  const f = await memberHolderFixture()
  await expect(f.verify()).resolves.toBeUndefined()
})

test('30-day member parent with a one-hour leaf authenticates', async () => {
  const f = await memberHolderFixture()
  const frozen = createRegistryControllerResolver({
    controllerID: f.did,
    prefix: f.log.chain,
    registry: f.registry,
  }).frozen()
  const payload = readCapability(fixtureToken(f.binding.capabilityDigest)).payload
  await expect(
    checkCapability({
      permission: { act: 'authenticate', res: 'kumiai/mls-leaf' },
      payload: {
        ...payload,
        cap: payload.capDigest == null ? undefined : fixtureToken(payload.capDigest),
      },
      atTime: payload.iat,
      methods: [frozen],
      maxDepth: 1,
      maxMemberGrantLifetime: 604_800,
    }),
  ).rejects.toThrow('member grant lifetime exceeds the maximum')
  await expect(f.verify()).resolves.toBeUndefined()
})

test('member holder grant over the group trustedGrantLifetime is refused', async () => {
  const f = await memberHolderFixture()
  const holderGrant = stringifyToken(
    await f.member.identity.signAuthorityToken({
      payload: {
        ...readCapability(f.holderGrant).payload,
        exp: 2_592_101,
      },
      embedLongForm: true,
    }),
  )
  await expect(f.verify({ holderGrantDigest: rememberToken(holderGrant) })).rejects.toMatchObject({
    detail: 'lifetime-cap',
  })
})

test('longer holder grant does not lengthen the leaf', async () => {
  const f = await memberHolderFixture()
  const capability = stringifyToken(
    await f.f.trusted.signAuthorityToken({
      embedLongForm: true,
      payload: { ...f.leafPayload, exp: 3801 },
    }),
  )
  await expect(f.verify({ capabilityDigest: rememberToken(capability) })).rejects.toMatchObject({
    detail: 'lifetime-cap',
  })
})

test('leaf minting accepts a well-formed member-rooted parent', async () => {
  const f = await memberHolderFixture()
  vi.spyOn(Date, 'now').mockReturnValue(200_000)
  const parent = rememberRawToken(
    await mintTrustedGrant({
      now: Date.now,
      signer: f.member.identity,
      controllerID: f.did,
      audience: f.f.trusted.id,
      leafKey: f.f.trusted.writeKey.publicKey,
      exp: 2_592_100,
      member: { add: f.member.add, g: 0 },
    }),
  )
  await expect(
    mintLeafCapability({
      now: Date.now,
      signer: f.f.trusted,
      controllerID: f.did,
      audience: f.f.device.id,
      leafKey: f.f.device.writeKey.publicKey,
      exp: 3800,
      parent,
    }),
  ).resolves.toEqual(expect.any(String))
})

test.each([
  ['structural', false],
  ['structural', true],
  ['full', false],
  ['full', true],
] as const)(
  '%s refuses a holder grant on a direct member binding (forged: %s)',
  async (stage, forged) => {
    const f = await memberHolderFixture()
    const capability = stringifyToken(
      await f.member.identity.signAuthorityToken({
        payload: {
          ...readCapability(f.holderGrant).payload,
          exp: 200,
        },
        embedLongForm: true,
      }),
    )
    await expect(
      f.verify(
        {
          capabilityDigest: rememberToken(capability),
          holderGrantDigest: rememberToken(forged ? `${f.holderGrant}x` : f.holderGrant),
        },
        {
          ...f.deps,
          judging: () => ({ registry: f.registry, stage, mode: 'admit' }),
        },
      ),
    ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  },
)

test.each(['retain', 'rejudge'] as const)(
  '%s judges a member holder on a root-kind primary with an unavailable registry',
  async (mode) => {
    const f = await memberHolderFixture()
    const parent = stringifyToken(
      await f.f.controller.signToken({
        payload: {
          ...readCapability(f.parent).payload,
          iss: f.f.controller.id,
          mbr: undefined,
        },
      }),
    )
    const capability = stringifyToken(
      await f.f.trusted.signAuthorityToken({
        embedLongForm: true,
        payload: { ...f.leafPayload, capDigest: rememberToken(parent) },
      }),
    )
    const judging: JudgingContext = { registry: registrySeed(), stage: 'full', mode }
    const checking = f.verify(
      { capabilityDigest: rememberToken(capability) },
      { ...f.deps, judging: () => judging },
    )
    if (mode === 'retain') await expect(checking).resolves.toBeUndefined()
    else await expect(checking).rejects.toMatchObject({ detail: 'member-unavailable' })
    await expect(
      f.verify(
        {
          capabilityDigest: rememberToken(capability),
          holderGrantDigest: rememberToken(`${f.holderGrant}x`),
        },
        {
          ...f.deps,
          judging: () => judging,
        },
      ),
    ).rejects.toMatchObject({ detail: 'holder-evidence-mismatch' })
  },
)
