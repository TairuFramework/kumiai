import { randomIdentity } from '@kokuin/token'
import {
  createCommit,
  defaultProposalTypes,
  encode,
  type IncomingMessageCallback,
  mlsMessageEncoder,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  CommitRejectedError,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'

async function twoMemberGroup(
  groupID: string,
  bobOptions?: { commitPolicy?: IncomingMessageCallback },
) {
  const alice = randomIdentity()
  const bob = randomIdentity()
  const tokens = new Map<string, string>()
  const resolveLedgerEntries = async (ids: Array<string>) =>
    ids.map((id) => {
      const token = tokens.get(id)
      if (token == null) throw new Error(`unknown ledger entry ${id}`)
      return token
    })
  const publish = (invite: Invite) => {
    for (const token of invite.ledgerEntries) tokens.set(ledgerEntryDigest(token), token)
  }

  const { group: created } = await createGroup({
    now: Date.now,
    identity: alice,
    groupID,
    resolveLedgerEntries,
  })
  const { invite } = await createInvite({
    group: created,
    identity: alice,
    recipientDID: bob.id,
    permission: 'member',
  })
  publish(invite)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity: bob })
  const added = await commitInvite({
    now: Date.now,
    group: created,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: bobGroup } = await processWelcome({
    identity: bob,
    invite,
    welcome: added.welcomeMessage,
    keyPackageBundle: bundle,
    ratchetTree: added.newGroup.state.ratchetTree,
    options: { resolveLedgerEntries, ...bobOptions },
  })
  return { alice, bob, aliceGroup: added.newGroup, bobGroup, resolveLedgerEntries, publish }
}

async function addCommitBytes(
  group: { context: unknown; state: unknown },
  keyPackage: unknown,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: group.context as Parameters<typeof createCommit>[0]['context'],
    state: group.state as Parameters<typeof createCommit>[0]['state'],
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: keyPackage as never },
      },
    ] as Parameters<typeof createCommit>[0]['extraProposals'],
  })
  return encode(mlsMessageEncoder, result.commit)
}

describe('CommitRejectedError carries the rejected commit', () => {
  test('the default policy path captures proposals and the sender leaf index', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('rejected-payload-default')
    const carol = randomIdentity()
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const bobCommit = await addCommitBytes(bobGroup, carolKP.publicPackage)

    expect.assertions(4)
    try {
      await aliceGroup.processMessage({ message: bobCommit })
    } catch (error) {
      expect(error).toBeInstanceOf(CommitRejectedError)
      const rejected = error as CommitRejectedError
      expect(rejected.proposals).toHaveLength(1)
      expect(rejected.proposals[0]?.proposal.proposalType).toBe(defaultProposalTypes.add)
      expect(rejected.senderLeafIndex).toBe(1)
    }
  })

  test('a caller commit policy rejecting captures the same payload', async () => {
    const commitPolicy = () => 'reject' as const
    const { alice, aliceGroup, bobGroup, publish } = await twoMemberGroup(
      'rejected-payload-caller',
      { commitPolicy },
    )

    const carol = randomIdentity()
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(carolInvite)
    const addedCarol = await commitInvite({
      now: Date.now,
      group: aliceGroup,
      keyPackage: carolKP.publicPackage,
      invite: carolInvite,
    })

    expect.assertions(4)
    try {
      await bobGroup.processMessage({ message: addedCarol.commitMessage })
    } catch (error) {
      expect(error).toBeInstanceOf(CommitRejectedError)
      const rejected = error as CommitRejectedError
      expect(rejected.proposals).toHaveLength(2)
      expect(rejected.proposals[0]?.proposal.proposalType).toBe(defaultProposalTypes.add)
      expect(rejected.senderLeafIndex).toBe(0)
    }
  })
})
