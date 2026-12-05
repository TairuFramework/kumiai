import { createFullIdentity, randomIdentity } from '@kokuin/token'
import { createCommit, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { expect, test } from 'vitest'

import {
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { commitLedgerEntries, commitWithEntries } from '../src/group-commit.js'
import { addDevice } from '../src/group-device.js'
import { buildBoundLeaf } from './fixtures/bound-leaf.js'
import {
  buildBoundKeyPackageBundle,
  joinBoundDevice,
  publishTokens,
} from './fixtures/device-harness.js'
import { commitProposals, engineContext, engineKeyPackage, engineState } from './fixtures/engine.js'
import { buildManagementCapability } from './fixtures/management-capability.js'

async function inviteFixture() {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const { group } = await createGroup({ now: Date.now, identity: alice, groupID: 'welcome-tree' })
  const { invite } = await createInvite({
    group,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  const keyPackageBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  return { group, bob, invite, keyPackageBundle }
}

test("joins from commitInvite's Welcome without a side tree", async () => {
  const { group, bob, invite, keyPackageBundle } = await inviteFixture()
  const { newGroup: inviter, welcomeMessage } = await commitInvite({
    now: Date.now,
    group,
    invite,
    keyPackage: keyPackageBundle.publicPackage,
  })
  const joined = await processWelcome({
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
    managerKey: deviceIdentity.publicKey,
  })
  const deviceSeed = new Uint8Array(32).fill(43)
  const identity = { ...createFullIdentity({ privateKey: deviceSeed }), privateKey: deviceSeed }
  const leaf = await buildBoundLeaf({ deviceSeed })
  const keyPackageBundle = await buildBoundKeyPackageBundle(leaf, deviceSeed)
  const { invite: roleInvite } = await createInvite({
    group: creatorGroup,
    identity: creatorIdentity,
    recipientDID: identity.id,
    permission: 'member',
  })
  const grant = await commitLedgerEntries({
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
      identity: bob,
      invite,
      welcome: encode(mlsMessageEncoder, result.welcome),
      keyPackageBundle,
    }),
  ).rejects.toThrow(/No RatchetTree passed and no ratchet_tree extension/)
})
