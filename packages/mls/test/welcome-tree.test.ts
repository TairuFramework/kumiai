import { createCommit, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { expect, test, vi } from 'vitest'

import { joinEngineWelcome } from '../src/engine/join.js'
import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { commitLedgerEntries, commitWithEntries } from '../src/group-commit.js'
import { resolveMLSContext } from '../src/group-context.js'
import { addDevice } from '../src/group-device.js'
import * as lifecycle from '../src/lifecycle.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import { fixtureToken, rememberToken } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { createFullIdentity, identityForGroup, randomIdentity } from './fixtures/device.js'
import {
  buildBoundKeyPackageBundle,
  joinBoundDevice,
  publishTokens,
} from './fixtures/device-harness.js'
import {
  bundleBytes,
  commitProposals,
  engineContext,
  engineKeyPackage,
  engineState,
  welcomeBytes,
} from './fixtures/engine.js'
import {
  agent,
  pipelineGroup,
  rawBundle,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

async function inviteFixture() {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: alice,
    groupID: 'welcome-tree',
  })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const keyPackageBundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  return { group, bob, invite, keyPackageBundle }
}

test("joins from commitInvite's Welcome without a side tree", async () => {
  const { group, bob, invite, keyPackageBundle } = await inviteFixture()
  const { newGroup: inviter, welcomeMessage } = await commitInvite({
    identity: identityForGroup(group),
    now: Date.now,
    group,
    invite,
    keyPackage: keyPackageBundle.publicPackage,
  })
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity: bob,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle,
  })
  expect(joined.group.epoch).toBe(inviter.epoch)
})

test("joins from addDevice's Welcome without a side tree", async () => {
  const {
    deviceGroup,
    deviceIdentity,
    deviceID,
    controllerID,
    creatorGroup,
    creatorIdentity,
    tokens,
  } = await joinBoundDevice()
  const { capability } = await buildManagementCapability({
    managerDID: deviceID,
    managerKey: deviceIdentity.writeKey.publicKey,
  })
  const deviceSeed = new Uint8Array(32).fill(43)
  const identity = {
    ...(await createFullIdentity({ privateKey: deviceSeed })),
    privateKey: deviceSeed,
  }
  const leaf = await buildBoundLeaf({ deviceSeed })
  const keyPackageBundle = await buildBoundKeyPackageBundle(leaf, deviceSeed)
  const { invite: roleInvite } = await createInvite({
    group: creatorGroup,
    identity: creatorIdentity,
    recipientDID: identity.id,
    permission: 'member',
  })
  const grant = await commitLedgerEntries({
    identity: identityForGroup(creatorGroup),
    group: creatorGroup,
    tokens: roleInvite.ledgerEntries.filter((token) => !creatorGroup.ledgerTokens.includes(token)),
  })
  publishTokens(tokens, grant.newGroup)
  await deviceGroup.processMessage({
    resolveCarriedTokens: async () => grant.carriedTokens,
    message: grant.commitMessage,
  })
  const { newGroup: inviter, welcomeMessage } = await addDevice({
    now: Date.now,
    group: deviceGroup,
    identity: deviceIdentity,
    keyPackage: keyPackageBundle.publicPackage,
    device: identity.id,
    controller: controllerID,
    capability,
  })
  const joined = await processWelcome({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    identity,
    invite: {
      groupID: inviter.groupID,
      recipientDID: identity.id,
      inviterID: deviceIdentity.id,
      ledgerEntries: inviter.ledgerTokens,
    },
    welcome: welcomeMessage,
    keyPackageBundle,
  })
  expect(joined.group.epoch).toBe(inviter.epoch)
})

test('refuses an Add commit without the ratchet-tree extension', async () => {
  const { group, keyPackageBundle } = await inviteFixture()
  await expect(
    commitWithEntries({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      proposals: commitProposals([
        {
          proposalType: defaultProposalTypes.add,
          add: { keyPackage: engineKeyPackage(keyPackageBundle.publicPackage) },
        },
      ]),
      enacted: [],
      ratchetTreeExtension: false,
    }),
  ).rejects.toThrow(/ratchet-tree extension is required/)
})

test('processWelcome rejects a Welcome that carries no tree', async () => {
  const { group, bob, invite, keyPackageBundle } = await inviteFixture()
  const result = await createCommit({
    context: engineContext(group),
    state: engineState(group),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(keyPackageBundle.publicPackage) },
      },
    ],
    ratchetTreeExtension: false,
  })
  if (result.welcome == null) throw new Error('Expected a Welcome')
  await expect(
    processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: encode(mlsMessageEncoder, result.welcome),
      keyPackageBundle,
    }),
  ).rejects.toThrow(/No RatchetTree passed and no ratchet_tree extension/)
})

test('Welcome admission rejudges an altered leaf capability after permissive engine admission', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  const rejudge = vi.spyOn(lifecycle, 'validateWelcomeTree')
  try {
    const { group } = await pipelineGroup()
    const identity = await agent(61)
    const binding = await timedBinding({ identity, iat: 100, exp: 200 })
    const token = fixtureToken(binding.capabilityDigest)
    const signatureStart = token.lastIndexOf('.') + 1
    const altered =
      token.slice(0, signatureStart) +
      (token[signatureStart] === 'A' ? 'B' : 'A') +
      token.slice(signatureStart + 1)
    const invalidBinding = { ...binding, capabilityDigest: rememberToken(altered) }
    const bundle = await rawBundle({ group, identity, binding: invalidBinding })
    const result = await rawCommit({
      group,
      proposals: [
        { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
      ],
    })
    if (result.welcome == null) throw new Error('Missing Welcome')
    const params = {
      identity,
      invite: {
        groupID: group.groupID,
        inviterID: (await agent(41)).id,
        recipientDID: identity.id,
        ledgerEntries: group.ledgerTokens,
      },
      welcome: welcomeBytes(result.welcome.welcome),
      keyPackageBundle: bundleBytes({ ...bundle, ownerDID: identity.id }),
    }
    const admitted = await joinEngineWelcome({ ...params, context: await resolveMLSContext() })
    expect(admitted.capabilityTokens).toContain(altered)
    await expect(processWelcome(params)).rejects.toMatchObject({ reason: 'signature-invalid' })
    expect(rejudge).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ stage: 'full', mode: 'rejudge' }),
    )
  } finally {
    rejudge.mockRestore()
    vi.useRealTimers()
  }
})
