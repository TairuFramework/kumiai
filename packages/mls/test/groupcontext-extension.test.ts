import { createCommit, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
import { toEngineExtensions } from '../src/engine/extensions.js'
import {
  CommitRejectedError,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { CommitPolicy, Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineState } from './fixtures/engine.js'

function inviteLedger() {
  const tokens = new Map<string, string>()
  return {
    publish: (invite: Invite) => {
      for (const token of invite.ledgerEntries) {
        tokens.set(ledgerEntryDigest(token), token)
      }
    },
    resolveLedgerEntries: async (ids: Array<string>) =>
      ids.map((id) => tokens.get(id)).filter((token): token is string => token != null),
  }
}

const ANCHOR_TYPE = 0xff00

function anchorExtension(did: string) {
  return {
    type: ANCHOR_TYPE,
    data: new TextEncoder().encode(did),
  }
}

function memberCapabilities() {
  const base = controlCapabilities()
  return { ...base, extensions: [...base.extensions, ANCHOR_TYPE] }
}

function readAnchor(
  extensions: ReadonlyArray<{
    type: number
    data: unknown
  }>,
): string | undefined {
  const ext = extensions.find((e) => e.type === ANCHOR_TYPE)
  return ext == null || !(ext.data instanceof Uint8Array)
    ? undefined
    : new TextDecoder().decode(ext.data)
}

describe('Gap 1 — custom GroupContext extension capabilities', () => {
  test('anchored group can invite and admit a member who reads the anchor', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'anchored-group',
      extensions: [anchorExtension(alice.id)],
    })
    expect(readAnchor(aliceGroup.extensions())).toBe(alice.id)

    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: memberCapabilities(),
    })

    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })

    const { welcomeMessage, commitMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(commitMessage).toBeInstanceOf(Uint8Array)

    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })
    expect(readAnchor(bobGroup.extensions())).toBe(alice.id)
  })

  test('group without custom extensions is unaffected', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'plain-group',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      options: { resolveControllerChain: fixtureResolveControllerChain },
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })
    expect(bobGroup.memberCount).toBe(2)
  })
})

const rejectAnchorMutation: CommitPolicy = (incoming) => {
  if (incoming.kind === 'commit') {
    for (const proposal of incoming.proposals) {
      if (
        proposal.kind === 'groupContextExtensions' &&
        proposal.extensions.some((e) => e.type === ANCHOR_TYPE)
      ) {
        return 'reject'
      }
    }
  }
  return 'accept'
}

describe('Gap 2 — commit policy hook', () => {
  test('per-handle policy rejects an anchor-mutating commit and keeps the epoch', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()

    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g2-group',
      extensions: [anchorExtension(alice.id)],
      commitPolicy: rejectAnchorMutation,
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
      capabilities: memberCapabilities(),
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        commitPolicy: rejectAnchorMutation,
      },
    })
    const epochBefore = bobGroup.epoch

    const mutation = await createCommit({
      context: engineContext(aliceAfterBob),
      state: engineState(aliceAfterBob),
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: { extensions: toEngineExtensions([anchorExtension(bob.id)]) },
        },
      ],
    })
    const mutatingCommit = encode(mlsMessageEncoder, mutation.commit)

    await expect(bobGroup.processMessage({ message: mutatingCommit })).rejects.toBeInstanceOf(
      CommitRejectedError,
    )
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test('normal Add commit is unaffected by the policy', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const ledger = inviteLedger()
    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g2-plain',
      commitPolicy: rejectAnchorMutation,
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        commitPolicy: rejectAnchorMutation,
        resolveLedgerEntries: ledger.resolveLedgerEntries,
      },
    })

    const carolBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    ledger.publish(carolInvite)
    const { commitMessage } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })

    await expect(bobGroup.processMessage({ message: commitMessage })).resolves.toBeNull()
    expect(bobGroup.memberCount).toBe(3)
  })

  test('per-call commitPolicy overrides the per-handle default', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const carol = await randomIdentity()
    const acceptAll: CommitPolicy = () => 'accept'
    const rejectAll: CommitPolicy = () => 'reject'

    const ledger = inviteLedger()
    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g2-override',
    })
    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite: bobInvite,
    })
    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite: bobInvite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
      options: {
        resolveControllerChain: fixtureResolveControllerChain,
        commitPolicy: acceptAll,
        resolveLedgerEntries: ledger.resolveLedgerEntries,
      },
    })
    const epochBefore = bobGroup.epoch

    const carolBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    ledger.publish(carolInvite)
    const { commitMessage } = await commitInvite({
      identity: identityForGroup(aliceAfterBob),
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })

    await expect(
      bobGroup.processMessage({ message: commitMessage, commitPolicy: rejectAll }),
    ).rejects.toBeInstanceOf(CommitRejectedError)
    expect(bobGroup.epoch).toBe(epochBefore)
  })

  test('commit policy survives on handles derived via commitInvite/removeMember', async () => {
    const alice = await randomIdentity()
    const bob = await randomIdentity()
    const { group: aliceGroup } = await createGroup({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: alice,
      groupID: 'g2-derive',
      commitPolicy: rejectAnchorMutation,
    })
    expect(aliceGroup.commitPolicy).toBe(rejectAnchorMutation)

    const bobBundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: bob,
    })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { newGroup: aliceAfterBob } = await commitInvite({
      identity: identityForGroup(aliceGroup),
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(aliceAfterBob.commitPolicy).toBe(rejectAnchorMutation)

    const { newGroup: aliceAfterRemove } = await removeMember({
      identity: identityForGroup(aliceAfterBob),
      group: aliceAfterBob,
      leafIndex: 1,
    })
    expect(aliceAfterRemove.commitPolicy).toBe(rejectAnchorMutation)
  })
})

test('capabilities preserve unknown codepoints outside ciphersuites', async () => {
  const base = controlCapabilities()
  const capabilities = {
    versions: [...base.versions, 0xff00],
    ciphersuites: [...base.ciphersuites, 0xff01],
    extensions: [...base.extensions, 0xf1ff],
    proposals: [...base.proposals, 0xf2ff],
    credentials: [...base.credentials, 0xf3ff],
  }
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'unknown-capabilities',
    capabilities,
  })
  const node = engineState(group).ratchetTree[0]
  if (node?.nodeType !== 1) throw new Error('expected leaf')
  for (const key of Object.keys(capabilities) as Array<keyof typeof capabilities>) {
    expect(node.leaf.capabilities[key]).toEqual(
      key === 'ciphersuites' ? [0xf00d] : expect.arrayContaining(capabilities[key]),
    )
  }
})

test('an unknown group extension round-trips', async () => {
  const data = new Uint8Array([1, 2, 3])
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID: 'unknown-extension',
    extensions: [{ type: 0xff10, data }],
  })
  expect(group.extensions()).toContainEqual({ type: 0xff10, data })
  const copy = group.extensions().find((ext) => ext.type === 0xff10)
  copy?.data.fill(9)
  expect(group.extensions()).toContainEqual({ type: 0xff10, data })
})
