import { randomIdentity } from '@kokuin/token'
import {
  createCommit,
  defaultProposalTypes,
  encode,
  type IncomingMessageCallback,
  makeCustomExtension,
  mlsMessageEncoder,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { controlCapabilities } from '../src/anchor.js'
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
import type { Invite } from '../src/types.js'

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
  return makeCustomExtension({
    extensionType: ANCHOR_TYPE,
    extensionData: new TextEncoder().encode(did),
  })
}

function memberCapabilities() {
  const base = controlCapabilities()
  return { ...base, extensions: [...base.extensions, ANCHOR_TYPE] }
}

function readAnchor(
  extensions: ReadonlyArray<{
    extensionType: number
    extensionData: unknown
  }>,
): string | undefined {
  const ext = extensions.find((e) => e.extensionType === ANCHOR_TYPE)
  return ext == null || !(ext.extensionData instanceof Uint8Array)
    ? undefined
    : new TextDecoder().decode(ext.extensionData)
}

describe('Gap 1 — custom GroupContext extension capabilities', () => {
  test('anchored group can invite and admit a member who reads the anchor', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'anchored-group',
      extensions: [anchorExtension(alice.id)],
    })
    expect(readAnchor(aliceGroup.state.groupContext.extensions)).toBe(alice.id)

    const bobBundle = await createKeyPackageBundle({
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
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(commitMessage).toBeInstanceOf(Uint8Array)

    const { group: bobGroup } = await processWelcome({
      identity: bob,
      invite,
      welcome: welcomeMessage,
      keyPackageBundle: bobBundle,
    })
    expect(readAnchor(bobGroup.state.groupContext.extensions)).toBe(alice.id)
  })

  test('group without custom extensions is unaffected', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'plain-group',
    })
    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage } = await commitInvite({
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
    })
    expect(bobGroup.memberCount).toBe(2)
  })
})

const rejectAnchorMutation: IncomingMessageCallback = (incoming) => {
  if (incoming.kind === 'commit') {
    for (const { proposal } of incoming.proposals) {
      if (
        proposal.proposalType === defaultProposalTypes.group_context_extensions &&
        'groupContextExtensions' in proposal &&
        proposal.groupContextExtensions.extensions.some((e) => e.extensionType === ANCHOR_TYPE)
      ) {
        return 'reject'
      }
    }
  }
  return 'accept'
}

describe('Gap 2 — commit policy hook', () => {
  test('per-handle policy rejects an anchor-mutating commit and keeps the epoch', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()

    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g2-group',
      extensions: [anchorExtension(alice.id)],
      commitPolicy: rejectAnchorMutation,
    })
    const bobBundle = await createKeyPackageBundle({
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
      options: { commitPolicy: rejectAnchorMutation },
    })
    const epochBefore = bobGroup.epoch

    const mutation = await createCommit({
      context: aliceAfterBob.context,
      state: aliceAfterBob.state,
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: { extensions: [anchorExtension(bob.id)] },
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
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const ledger = inviteLedger()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g2-plain',
      commitPolicy: rejectAnchorMutation,
    })
    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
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
        commitPolicy: rejectAnchorMutation,
        resolveLedgerEntries: ledger.resolveLedgerEntries,
      },
    })

    const carolBundle = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    ledger.publish(carolInvite)
    const { commitMessage } = await commitInvite({
      now: Date.now,
      group: aliceAfterBob,
      keyPackage: carolBundle.publicPackage,
      invite: carolInvite,
    })

    await expect(bobGroup.processMessage({ message: commitMessage })).resolves.toBeNull()
    expect(bobGroup.memberCount).toBe(3)
  })

  test('per-call commitPolicy overrides the per-handle default', async () => {
    const alice = randomIdentity()
    const bob = randomIdentity()
    const carol = randomIdentity()
    const acceptAll: IncomingMessageCallback = () => 'accept'
    const rejectAll: IncomingMessageCallback = () => 'reject'

    const ledger = inviteLedger()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g2-override',
    })
    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite: bobInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { welcomeMessage, newGroup: aliceAfterBob } = await commitInvite({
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
      options: { commitPolicy: acceptAll, resolveLedgerEntries: ledger.resolveLedgerEntries },
    })
    const epochBefore = bobGroup.epoch

    const carolBundle = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { invite: carolInvite } = await createInvite({
      group: aliceAfterBob,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    ledger.publish(carolInvite)
    const { commitMessage } = await commitInvite({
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
    const alice = randomIdentity()
    const bob = randomIdentity()
    const { group: aliceGroup } = await createGroup({
      now: Date.now,
      identity: alice,
      groupID: 'g2-derive',
      commitPolicy: rejectAnchorMutation,
    })
    expect(aliceGroup.commitPolicy).toBe(rejectAnchorMutation)

    const bobBundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
    const { invite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: bob.id,
      permission: 'member',
    })
    const { newGroup: aliceAfterBob } = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: bobBundle.publicPackage,
      invite,
    })
    expect(aliceAfterBob.commitPolicy).toBe(rejectAnchorMutation)

    const { newGroup: aliceAfterRemove } = await removeMember({
      group: aliceAfterBob,
      leafIndex: 1,
    })
    expect(aliceAfterRemove.commitPolicy).toBe(rejectAnchorMutation)
  })
})
