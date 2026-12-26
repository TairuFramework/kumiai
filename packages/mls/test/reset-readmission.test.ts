import { audienceConfirmation } from '@kokuin/capability'
import {
  createControllerIdentity,
  createInception,
  createReset,
  didFromInception,
  type SignedEvent,
} from '@kokuin/controller'
import { type MultiKeyIdentity, stringifyToken } from '@kokuin/token'
import { defaultProposalTypes } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { mintTrustedGrant } from '../src/capability.js'
import { asControllerLog } from '../src/controller-log.js'
import { createDIDAuthenticationService } from '../src/engine/authentication.js'
import { makeEngineCredential as makeMLSCredential } from '../src/engine/credential.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import { ownedLeaf } from '../src/engine/state-access.js'
import { commitInvite, commitWithEntries, createInvite } from '../src/group-commit.js'
import {
  commitSelfRemovals,
  proposeSelfRemoval,
  removeLapsedLeaves,
  renewLeaf,
  revokeWithProof,
} from '../src/group-lifecycle.js'
import { processWelcome } from '../src/group-welcome.js'
import { validateEntry } from '../src/lifecycle.js'
import {
  authority,
  DEVICE_ENTRY_TYPE,
  denySetOf,
  mayReadmitResetDevice,
  registryApply,
  registrySeed,
} from '../src/registry.js'
import { acceptsCredential } from './fixtures/authentication.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
  rememberRawToken,
  rememberToken,
} from './fixtures/capability-tokens.js'
import { revokeChain } from './fixtures/controller-chain.js'
import { fixtureHead, fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup } from './fixtures/device.js'
import {
  bundleBytes,
  commitProposals,
  reconstructGroup as deriveGroup,
  engineContext,
  engineState,
  publicPackageBytes,
} from './fixtures/engine.js'
import { controllerSeed } from './fixtures/lifecycle-ledger.js'
import {
  agent,
  belowGateWelcome,
  controllerID,
  inception,
  lowLevelWelcome,
  pipelineGroup,
  rawBundle,
  timedBinding,
  welcomeBoundary,
  withoutHolderEvidence,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(150_000))
afterEach(() => vi.restoreAllMocks())

async function revoke(log: Array<SignedEvent>, subject: string): Promise<SignedEvent> {
  return await revokeChain({
    seed: controllerSeed,
    profile: 0,
    did: controllerID,
    chain: log,
    subject,
  })
}

async function resetRemoved() {
  const setup = await pipelineGroup()
  const target = await agent(51)
  const old = await timedBinding({ identity: target, iat: 100, exp: 200 })
  const fixture = await lowLevelWelcome({ group: setup.group, identity: target, binding: old })
  const log = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(fixture.author),
      now: Date.now,
      group: fixture.author,
      binding: await timedBinding({ identity: setup.identity, iat: 150, exp: 250, prefix: log }),
    }),
  )
  const reset = await revokeWithProof({
    identity: identityForGroup(renewed.newGroup),
    group: renewed.newGroup,
    reset: true,
    log: asControllerLog(log),
  })
  expect(reset.status).toBe('built')
  if (reset.status !== 'built') throw new Error('Missing reset')
  const group = reset.result.newGroup
  expect(group.registry.devices.get(target.id)).toMatchObject({
    status: 'revoked',
    reason: 'reset',
  })
  expect(authority({ registry: group.registry, issuer: target.id })).toBe(target.id)
  return { ...setup, group, target, old, log }
}

test('reset keeps reset-only readmission', async () => {
  const { group, identity, target, log } = await resetRemoved()
  const binding = await timedBinding({ identity: target, iat: 150, exp: 250, prefix: log })
  const bundle = await rawBundle({ group, identity: target, binding })
  const { invite } = await createInvite({ group, identity, recipientDID: target.id })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const receiver = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group,
    state: structuredClone(engineState(group)) as EngineState,
  })
  await receiver.processMessage({
    resolveCarriedTokens: async () => added.carriedTokens,
    message: added.commitMessage,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: target,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: target.id }),
  })
  for (const member of [added.newGroup, receiver, joined]) {
    expect(member.registry.devices.get(target.id)).toEqual({
      controller: controllerID,
      status: 'active',
    })
    expect(authority({ registry: member.registry, issuer: target.id })).toBe(controllerID)
  }
  const commit = await commitWithEntries({
    identity: identityForGroup(joined),
    group: joined,
    proposals: [],
    enacted: [],
    requireAdmin: false,
  })
  await added.newGroup.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(commit.commit),
    message: commit.commit,
  })
  expect(added.newGroup.epoch).toBe(joined.epoch + 1n)
})

test('resetRemovedDeviceRefusedWithOldGenerationEvidence', async () => {
  const { group, target, old } = await resetRemoved()
  const bundle = await rawBundle({ group, identity: target, binding: old })
  expect(
    await mayReadmitResetDevice({
      registry: group.registry,
      parsed: { id: target.id, controller: old },
    }),
  ).toBe(false)
  await expect(
    commitWithEntries({
      identity: identityForGroup(group),
      ratchetTreeExtension: true,
      group,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ]),
      enacted: [],
      requireAdmin: false,
    }),
  ).rejects.toMatchObject({ detail: 'denied-id' })
  const welcome = await welcomeBoundary({ group, identity: target, binding: old })
  await expect(welcome.process()).rejects.toThrow()
})

test('authentication validateCredential agrees with checkBinding for reset evidence', async () => {
  const { group, target, old, log } = await resetRemoved()
  const fresh = await timedBinding({ identity: target, iat: 150, exp: 250, prefix: log })
  for (const [binding, accepted] of [
    [old, false],
    [fresh, true],
  ] as const) {
    const bundle = await rawBundle({ group, identity: target, binding })
    expect(
      await acceptsCredential(engineContext(group).authService, {
        credential: makeMLSCredential({ identity: target, controller: binding }),
        signaturePublicKey: target.writeKey.publicKey,
      }),
    ).toBe(accepted)
    if (accepted)
      await expect(
        validateEntry({
          judging: {
            tokens: fixtureLookup(),
            registry: group.registry,
            stage: 'full',
            mode: 'admit',
          },
          group,
          leaf: ownedLeaf(bundle.publicPackage.leafNode),
        }),
      ).resolves.toBeUndefined()
    else
      await expect(
        validateEntry({
          judging: {
            tokens: fixtureLookup(),
            registry: group.registry,
            stage: 'full',
            mode: 'admit',
          },
          group,
          leaf: ownedLeaf(bundle.publicPackage.leafNode),
        }),
      ).rejects.toMatchObject({
        detail: 'denied-id',
      })
  }
})

test('subjectRevokedDeviceStillRefused', async () => {
  const setup = await pipelineGroup()
  const target = await agent(51)
  const log = [inception, await revoke([inception], target.id)]
  const result = await revokeWithProof({
    identity: identityForGroup(setup.group),
    group: setup.group,
    deny: [target.id],
    log: asControllerLog(log),
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing revoke')
  const bundle = await rawBundle({
    group: result.result.newGroup,
    identity: target,
    binding: await timedBinding({ identity: target, iat: 150, exp: 250 }),
  })
  await expect(
    validateEntry({
      judging: {
        tokens: fixtureLookup(),
        registry: result.result.newGroup.registry,
        stage: 'full',
        mode: 'admit',
      },
      group: result.result.newGroup,
      leaf: ownedLeaf(bundle.publicPackage.leafNode),
    }),
  ).rejects.toMatchObject({ detail: 'denied-id' })
  expect(
    await acceptsCredential(engineContext(result.result.newGroup).authService, {
      credential: bundle.publicPackage.leafNode.credential,
      signaturePublicKey: target.writeKey.publicKey,
    }),
  ).toBe(false)
})

test('cascadeRevokedDeviceStillRefused', async () => {
  const setup = await pipelineGroup()
  const issuer = await agent(61)
  const target = await agent(51)
  const parent = await trustedGrant(issuer, [inception])
  const chained = await timedBinding({ identity: target, iat: 150, exp: 250, issuer, parent })
  const fixture = await belowGateWelcome({
    group: setup.group,
    identity: target,
    binding: withoutHolderEvidence(chained),
  })
  const result = await revokeWithProof({
    identity: identityForGroup(fixture.author),
    group: fixture.author,
    deny: [issuer.id],
    log: asControllerLog([inception, await revoke([inception], issuer.id)]),
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing cascade')
  const group = result.result.newGroup
  expect(group.registry.devices.get(target.id)).toMatchObject({
    status: 'revoked',
    cascadedFrom: issuer.id,
  })
  const binding = await timedBinding({ identity: target, iat: 150, exp: 250 })
  const bundle = await rawBundle({ group, identity: target, binding })
  await expect(
    validateEntry({
      judging: { tokens: fixtureLookup(), registry: group.registry, stage: 'full', mode: 'admit' },
      group,
      leaf: ownedLeaf(bundle.publicPackage.leafNode),
    }),
  ).rejects.toMatchObject({
    detail: 'denied-id',
  })
  expect(
    await acceptsCredential(engineContext(group).authService, {
      credential: bundle.publicPackage.leafNode.credential,
      signaturePublicKey: target.writeKey.publicKey,
    }),
  ).toBe(false)
  const resetLog = [inception, await createReset({ seed: controllerSeed, profile: 0, gen: 1 })]
  const resetCascade = await registryApply({
    tokens: fixtureLookup(),
    verified: {
      issuer: group.credential.id,
      entry: {
        groupID: group.groupID,
        type: DEVICE_ENTRY_TYPE,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(resetLog),
          revoked: [{ did: target.id, cascadedFrom: issuer.id }],
        },
      },
    },
    state: registrySeed(),
    controllerID,
  })
  const fresh = await timedBinding({ identity: target, iat: 150, exp: 250, prefix: resetLog })
  expect(
    await mayReadmitResetDevice({
      registry: resetCascade,
      parsed: { id: target.id, controller: fresh },
    }),
  ).toBe(false)
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      judging: () => ({ registry: resetCascade, stage: 'full', mode: 'admit' }),
    }).validateCredential(
      makeMLSCredential({ identity: target, controller: fresh }),
      target.writeKey.publicKey,
    ),
  ).toBe(false)
  const registry = await registryApply({
    tokens: fixtureLookup(),
    verified: {
      issuer: group.credential.id,
      entry: {
        groupID: group.groupID,
        type: DEVICE_ENTRY_TYPE,
        subject: controllerID,
        value: {
          effects: [],
          removed: [],
          op: 'reset',
          proof: asControllerLog(resetLog),
          revoked: [{ did: target.id }],
        },
      },
    },
    state: group.registry,
    controllerID,
  })
  const added = await registryApply({
    tokens: fixtureLookup(),
    verified: {
      issuer: group.credential.id,
      entry: {
        groupID: group.groupID,
        type: DEVICE_ENTRY_TYPE,
        subject: target.id,
        value: { op: 'add', controller: controllerID },
      },
    },
    state: registry,
  })
  expect(added.devices.get(target.id)).toMatchObject({ status: 'revoked', cascadedFrom: issuer.id })
  expect(
    await mayReadmitResetDevice({
      registry: added,
      parsed: {
        id: target.id,
        controller: await timedBinding({ identity: target, iat: 150, exp: 250, prefix: resetLog }),
      },
    }),
  ).toBe(false)
})

async function trustedGrant(identity: MultiKeyIdentity, prefix: Array<SignedEvent>) {
  return rememberRawToken(
    await mintTrustedGrant({
      now: Date.now,
      signer: await createControllerIdentity({
        seed: controllerSeed,
        profile: 0,
        log: asControllerLog(prefix),
      }),
      controllerID,
      audience: identity.id,
      leafKey: identity.writeKey.publicKey,
      exp: 1000,
    }),
  )
}

test('chained post-reset holder evidence permits re-entry and authentication agrees', async () => {
  const { group, identity, target, log } = await resetRemoved()
  const issuer = await agent(61)
  const parent = await trustedGrant(issuer, log)
  const old = await timedBinding({
    identity: target,
    iat: 150,
    exp: 250,
    issuer,
    parent: await trustedGrant(issuer, [inception]),
  })
  const fresh = await timedBinding({
    identity: target,
    iat: 150,
    exp: 250,
    issuer,
    parent,
    prefix: log,
  })
  for (const [binding, accepted] of [
    [old, false],
    [fresh, true],
    [withoutHolderEvidence(fresh), false],
  ] as const) {
    const credential = makeMLSCredential({ identity: target, controller: binding })
    expect(
      await acceptsCredential(engineContext(group).authService, {
        credential,
        signaturePublicKey: target.writeKey.publicKey,
      }),
    ).toBe(accepted)
    const bundle = await rawBundle({ group, identity: target, binding })
    if (accepted)
      await expect(
        validateEntry({
          judging: {
            tokens: fixtureLookup(),
            registry: group.registry,
            stage: 'full',
            mode: 'admit',
          },
          group,
          leaf: ownedLeaf(bundle.publicPackage.leafNode),
        }),
      ).resolves.toBeUndefined()
    else
      await expect(
        validateEntry({
          judging: {
            tokens: fixtureLookup(),
            registry: group.registry,
            stage: 'full',
            mode: 'admit',
          },
          group,
          leaf: ownedLeaf(bundle.publicPackage.leafNode),
        }),
      ).rejects.toThrow()
  }
  const bundle = await rawBundle({ group, identity: target, binding: fresh })
  const { invite } = await createInvite({ group, identity, recipientDID: target.id })
  const added = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    keyPackage: publicPackageBytes(bundle.publicPackage),
    invite,
  })
  const { group: joined } = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: target,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundleBytes({ ...bundle, ownerDID: target.id }),
  })
  expect(joined.registry.devices.get(target.id)?.status).toBe('active')
  expect(group.registry.devices.get(target.id)?.status).toBe('revoked')
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
      deviceDenySet: () => group.currentDenySet(),
    }).validateCredential(bundle.publicPackage.leafNode.credential, target.writeKey.publicKey),
  ).toBe(false)
})

test('resetThenSubjectRevokedStaysTerminal', async () => {
  const { group, target, log } = await resetRemoved()
  const result = await revokeWithProof({
    identity: identityForGroup(group),
    group,
    deny: [target.id],
    log: asControllerLog([...log, await revoke(log, target.id)]),
  })
  expect(result.status).toBe('built')
  if (result.status !== 'built') throw new Error('Missing revoke')
  expect(result.result.newGroup.registry.devices.get(target.id)?.reason).toBeUndefined()
  const bundle = await rawBundle({
    group: result.result.newGroup,
    identity: target,
    binding: await timedBinding({ identity: target, iat: 150, exp: 250, prefix: log }),
  })
  await expect(
    validateEntry({
      judging: {
        tokens: fixtureLookup(),
        registry: result.result.newGroup.registry,
        stage: 'full',
        mode: 'admit',
      },
      group: result.result.newGroup,
      leaf: ownedLeaf(bundle.publicPackage.leafNode),
    }),
  ).rejects.toMatchObject({ detail: 'denied-id' })
  const plain = await registryApply({
    tokens: fixtureLookup(),
    verified: {
      issuer: group.credential.id,
      entry: {
        groupID: group.groupID,
        type: DEVICE_ENTRY_TYPE,
        subject: target.id,
        value: { op: 'revoke' },
      },
    },
    state: group.registry,
  })
  expect(plain.devices.get(target.id)?.reason).toBeUndefined()
  const add = async (registry: typeof group.registry) =>
    await registryApply({
      tokens: fixtureLookup(),
      verified: {
        issuer: group.credential.id,
        entry: {
          groupID: group.groupID,
          type: DEVICE_ENTRY_TYPE,
          subject: target.id,
          value: { op: 'add', controller: controllerID },
        },
      },
      state: registry,
    })
  expect((await add(group.registry)).devices.get(target.id)).toEqual({
    controller: controllerID,
    status: 'active',
  })
  expect((await add(plain)).devices.get(target.id)?.status).toBe('revoked')
})

test.each(['ordinary Remove', 'self-removal'] as const)(
  'reset re-admission followed by %s has a reproducible registry',
  async (removal) => {
    const { group, identity, target, log, tokens } = await resetRemoved()
    const observer = await agent(61)
    const observerBundle = await rawBundle({
      group,
      identity: observer,
      binding: await timedBinding({ identity: observer, iat: 150, exp: 350, prefix: log }),
    })
    const { invite: observerInvite } = await createInvite({
      group,
      identity,
      recipientDID: observer.id,
    })
    const observerAdd = await commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      keyPackage: publicPackageBytes(observerBundle.publicPackage),
      invite: observerInvite,
    })
    const { group: receiver } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: observer,
      invite: observerInvite,
      welcome: observerAdd.welcomeMessage,
      keyPackageBundle: bundleBytes({ ...observerBundle, ownerDID: observer.id }),
    })
    const binding = await timedBinding({ identity: target, iat: 150, exp: 200, prefix: log })
    const bundle = await rawBundle({ group: observerAdd.newGroup, identity: target, binding })
    const { invite } = await createInvite({
      group: observerAdd.newGroup,
      identity,
      recipientDID: target.id,
    })
    const added = await commitInvite({
      identity: identityForGroup(observerAdd.newGroup),
      now: Date.now,
      group: observerAdd.newGroup,
      keyPackage: publicPackageBytes(bundle.publicPackage),
      invite,
    })
    await receiver.processMessage({
      resolveCarriedTokens: async () => added.carriedTokens,
      message: added.commitMessage,
    })
    const { group: joined } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: target,
      invite,
      welcome: added.welcomeMessage,
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: target.id }),
    })
    let author = added.newGroup
    if (removal === 'ordinary Remove') {
      vi.spyOn(Date, 'now').mockReturnValue(210_000)
      const renewal = await renewLeaf(
        fixtureOptions({
          identity: identityForGroup(author),
          now: Date.now,
          group: author,
          binding: await timedBinding({ identity, iat: 210, exp: 310, prefix: log }),
        }),
      )
      for (const held of renewal.newGroup.ledger) tokens.set(held.entryID, held.token)
      await receiver.processMessage({
        resolveCarriedTokens: async () => renewal.carriedTokens,
        message: renewal.commitMessage,
      })
      author = renewal.newGroup
    }
    if (removal === 'self-removal') {
      const proposal = await proposeSelfRemoval(joined, { persist: () => {} })
      await author.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
        message: proposal.frame,
      })
      await receiver.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
        message: proposal.frame,
      })
    }
    const removed =
      removal === 'ordinary Remove'
        ? (await removeLapsedLeaves({ group: author, identity: identityForGroup(author) })).result
        : await commitSelfRemovals({ group: author, identity: identityForGroup(author) })
    if (removed == null) throw new Error('Missing removal')
    for (const held of removed.newGroup.ledger) tokens.set(held.entryID, held.token)
    await receiver.processMessage({
      resolveCarriedTokens: async () => removed.carriedTokens,
      message: removed.commitMessage,
    })
    author = removed.newGroup
    const reconstructed = await deriveGroup({
      capabilityTokens: [...fixtureLookup().held.values()],
      group: author,
      state: structuredClone(engineState(author)) as EngineState,
    })
    const later = await agent(71)
    const laterBinding = await timedBinding({
      identity: later,
      iat: removal === 'ordinary Remove' ? 210 : 150,
      exp: 310,
      prefix: log,
    })
    const laterBundle = await rawBundle({ group: author, identity: later, binding: laterBinding })
    const { invite: laterInvite } = await createInvite({
      group: author,
      identity,
      recipientDID: later.id,
    })
    const laterAdd = await commitInvite({
      identity: identityForGroup(author),
      now: Date.now,
      group: author,
      keyPackage: publicPackageBytes(laterBundle.publicPackage),
      invite: laterInvite,
    })
    const { group: laterJoiner } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: later,
      invite: laterInvite,
      welcome: laterAdd.welcomeMessage,
      keyPackageBundle: bundleBytes({ ...laterBundle, ownerDID: later.id }),
    })
    const expected = author.registry.devices.get(target.id)
    expect(expected).toMatchObject({ status: 'revoked', reason: 'reset' })
    for (const member of [author, receiver, reconstructed, laterJoiner]) {
      expect(member.registry.devices.get(target.id)).toEqual(expected)
      expect(denySetOf(member.registry)).toEqual(denySetOf(author.registry))
      expect(authority({ registry: member.registry, issuer: target.id })).toBe(target.id)
      expect(
        await acceptsCredential(engineContext(member).authService, {
          credential: makeMLSCredential({ identity: target }),
          signaturePublicKey: target.writeKey.publicKey,
        }),
      ).toBe(false)
    }
  },
)

test('ordinary Add refuses expired post-reset evidence', async () => {
  const { group, identity, target, log } = await resetRemoved()
  vi.spyOn(Date, 'now').mockReturnValue(210_000)
  const renewed = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      binding: await timedBinding({ identity, iat: 210, exp: 310, prefix: log }),
    }),
  )
  const binding = await timedBinding({ identity: target, iat: 150, exp: 200, prefix: log })
  const bundle = await rawBundle({ group: renewed.newGroup, identity: target, binding })
  await expect(
    commitWithEntries({
      identity: identityForGroup(renewed.newGroup),
      ratchetTreeExtension: true,
      group: renewed.newGroup,
      proposals: commitProposals([
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ]),
      enacted: [],
      requireAdmin: false,
    }),
  ).rejects.toMatchObject({ detail: 'lapsed' })
})

test('authentication refuses reset readmission under a different genuine controller', async () => {
  const { group, target } = await resetRemoved()
  const seed = new Uint8Array(32).fill(91)
  const inception = await createInception({ seed: seed, profile: 0 })
  const id = didFromInception(inception.event)
  const prefix = [inception, await createReset({ seed: seed, profile: 0, gen: 1 })]
  const signer = await createControllerIdentity({ seed, profile: 0, log: asControllerLog(prefix) })
  const binding = {
    id,
    head: fixtureHead(prefix),
    capabilityDigest: rememberToken(
      stringifyToken(
        await signer.signToken({
          payload: {
            sub: id,
            aud: target.id,
            act: 'authenticate',
            res: 'kumiai/mls-leaf',
            cnf: audienceConfirmation({ alg: 'EdDSA', publicKey: target.writeKey.publicKey }),
            iat: 150,
            exp: 250,
          },
        }),
      ),
    ),
  }
  const credential = makeMLSCredential({ identity: target, controller: binding })
  expect(
    await createDIDAuthenticationService({
      directGrantsOnly: () => false,
      resolveControllerChain: fixtureResolveControllerChain,
      tokens: fixtureLookup,
    }).validateCredential(credential, target.writeKey.publicKey),
  ).toBe(true)
  expect(
    await acceptsCredential(engineContext(group).authService, {
      credential,
      signaturePublicKey: target.writeKey.publicKey,
    }),
  ).toBe(false)
  const bundle = await rawBundle({ group, identity: target, binding })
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
