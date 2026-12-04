import { randomIdentity } from '@kokuin/token'
import {
  contentTypes,
  createCommit,
  createProposal,
  createUpdateProposal,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
  wireformats,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import { incomingFacts, toIncomingChange } from '../src/engine/incoming.js'
import type { EngineState } from '../src/engine/state.js'
import { treeView } from '../src/engine/tree.js'
import type { GroupHandle } from '../src/group.js'
import {
  CommitRejectedError,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  processWelcome,
} from '../src/group.js'
import { serializeGroupState } from '../src/group-state.js'
import type { CommitPolicy, IncomingChange, KeyPackageBytes } from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import type { Invite } from '../src/types.js'
import { engineContext, engineKeyPackage, engineState } from './fixtures/engine.js'

/**
 * Alice (admin) plus bob (member), sharing a ledger-entry resolver. The same shape
 * `app-message.test.ts` uses — repeated rather than shared, because a helper that grows a
 * parameter for every caller is worse than two short ones.
 *
 * `bobOptions` threads extra `processWelcome` options — e.g. a caller `commitPolicy` — onto
 * bob's join alone; alice's side always runs under the anchored default. `publish` is
 * returned so a caller can fold a LATER invite's ledger entries into the same resolver both
 * handles already share, without duplicating the resolver/tokens setup.
 */
async function twoMemberGroup(groupID: string, bobOptions?: { commitPolicy?: CommitPolicy }) {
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
    options: { resolveLedgerEntries, ...bobOptions },
  })
  return { alice, bob, aliceGroup: added.newGroup, bobGroup, resolveLedgerEntries, publish }
}

/**
 * A raw Add commit, built past `commitInvite`'s admin guard — it stands in for a client that
 * skipped that guard, so the RECEIVING side has to reject it on its own.
 */
async function addCommitBytes(
  group: GroupHandle,
  keyPackage: KeyPackageBytes,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: engineContext(group) as Parameters<typeof createCommit>[0]['context'],
    state: engineState(group) as Parameters<typeof createCommit>[0]['state'],
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(keyPackage) },
      },
    ] as Parameters<typeof createCommit>[0]['extraProposals'],
  })
  return encode(mlsMessageEncoder, result.commit)
}

/**
 * Every other CommitRejectedError test in this package asserts `instanceof` or `toThrow`, so
 * nothing reads a field off the caught error and the capture could regress to an empty object
 * undetected. These two read the fields.
 */
describe('CommitRejectedError carries the rejected commit', () => {
  test('the default policy path captures proposals and the sender leaf index', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('rejected-payload-default')
    const carol = randomIdentity()
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    const bobCommit = await addCommitBytes(bobGroup, carolKP.publicPackage)

    // `rejects.toThrow` cannot reach the fields — the whole point here is the caught object.
    expect.assertions(4)
    try {
      await aliceGroup.processMessage({ message: bobCommit })
    } catch (error) {
      expect(error).toBeInstanceOf(CommitRejectedError)
      const rejected = error as CommitRejectedError
      expect(rejected.proposals).toHaveLength(1)
      expect(rejected.proposals[0]?.kind).toBe('add')
      // Bob is the second leaf: alice created the group, bob was added to it.
      expect(rejected.senderLeafIndex).toBe(1)
    }
  })

  test('a rejected commit reports kumiai proposals and leaves state unchanged', async () => {
    // A policy that refuses every incoming commit. `GroupOptions.commitPolicy` REPLACES the
    // anchored `defaultCommitPolicy` for the handle it's set on — it does not compose with it
    // (see the doc on `commitPolicy` in `../src/types.js`) — so this exercises the
    // caller-dispatch branch of `wrapCommitPolicy`'s shared capture (`group-handle.ts:801`),
    // distinct from the default-policy branch the test above covers.
    const commitPolicy = () => 'reject' as const
    const { alice, aliceGroup, bobGroup, publish } = await twoMemberGroup(
      'rejected-payload-caller',
      { commitPolicy },
    )

    const carol = randomIdentity()
    const carolKP = await createKeyPackageBundle({ now: Date.now, identity: carol })
    // A REAL invite, not `addCommitBytes`'s bare raw commit (that's the shape, for a
    // commit `defaultCommitPolicy` also rejects — admin-valid but unrostered). Carol's role
    // grant rides this commit and folds into `candidateRoster`, so `defaultCommitPolicy`
    // would ACCEPT it. Only bob's caller policy stands against it, isolating that branch:
    // a regression that always fell through to the default policy would let this commit
    // through instead of rejecting it.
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

    const epoch = bobGroup.epoch
    const bytes = serializeGroupState(bobGroup)
    expect.assertions(6)
    try {
      await bobGroup.processMessage({ message: addedCarol.commitMessage })
    } catch (error) {
      expect(error).toBeInstanceOf(CommitRejectedError)
      const rejected = error as CommitRejectedError
      // Unlike the bare `addCommitBytes` commit, `commitInvite` also rides a
      // `group_context_extensions` proposal moving the ledger head — the Add proposal
      // (index 0; `commitWithEntries` appends the head-move proposal after it) plus that one.
      expect(rejected.proposals).toHaveLength(2)
      expect(rejected.proposals[0]?.kind).toBe('add')
      // Alice is the first leaf: she created the group.
      expect(rejected.senderLeafIndex).toBe(0)
      expect(bobGroup.epoch).toBe(epoch)
      expect(serializeGroupState(bobGroup)).toEqual(bytes)
    }
  })
})

test('policy receives a kumiai IncomingChange', async () => {
  let seen: IncomingChange | undefined
  const setup = await twoMemberGroup('incoming-change')
  const { bobGroup, alice, publish } = setup
  const third = randomIdentity()
  const thirdBundle = await createKeyPackageBundle({ now: Date.now, identity: third })
  const { invite } = await createInvite({
    group: setup.aliceGroup,
    identity: alice,
    recipientDID: third.id,
    permission: 'member',
  })
  publish(invite)
  const added = await commitInvite({
    now: Date.now,
    group: setup.aliceGroup,
    keyPackage: thirdBundle.publicPackage,
    invite,
  })
  await bobGroup.processMessage({ message: added.commitMessage })
  const aliceGroup = added.newGroup
  const carol = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
  const credential = engineKeyPackage(carol.publicPackage).leafNode.credential
  if (!('identity' in credential)) throw new Error('Missing identity')
  const result = await createCommit({
    context: engineContext(aliceGroup),
    state: engineState(aliceGroup),
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(carol.publicPackage) },
      },
      { proposalType: defaultProposalTypes.remove, remove: { removed: 2 } },
    ],
  })
  await expect(
    bobGroup.processMessage({
      message: encode(mlsMessageEncoder, result.commit),
      commitPolicy: (change) => {
        seen = change
        return 'reject'
      },
    }),
  ).rejects.toBeInstanceOf(CommitRejectedError)
  expect(seen).toEqual({
    kind: 'commit',
    committer: { kind: 'member', leafIndex: 0 },
    proposals: [
      { kind: 'add', identity: credential.identity, sender: { kind: 'member', leafIndex: 0 } },
      { kind: 'remove', removed: 2, sender: { kind: 'member', leafIndex: 0 } },
    ],
  })
})

test('an inline Update projects its leaf and identity', async () => {
  const { aliceGroup } = await twoMemberGroup('incoming-update')
  const update = await createUpdateProposal({
    context: engineContext(aliceGroup),
    state: engineState(aliceGroup),
    wireAsPublicMessage: true,
  })
  if (
    update.message.wireformat !== wireformats.mls_public_message ||
    update.message.publicMessage.content.contentType !== contentTypes.proposal
  )
    throw new Error('Missing proposal')
  const proposal = update.message.publicMessage.content.proposal
  const facts = incomingFacts(engineState(aliceGroup) as EngineState, {
    kind: 'commit',
    senderLeafIndex: 1,
    proposals: [{ proposal, senderLeafIndex: 0 }],
  })
  const old = engineState(aliceGroup).ratchetTree[0]
  if (old?.nodeType !== 1 || !('identity' in old.leaf.credential))
    throw new Error('Missing identity')
  expect(toIncomingChange(facts)).toEqual({
    kind: 'commit',
    committer: { kind: 'member', leafIndex: 1 },
    proposals: [
      {
        kind: 'update',
        leafIndex: 0,
        identity: old.leaf.credential.identity,
        sender: { kind: 'member', leafIndex: 0 },
      },
    ],
  })
  if (facts.kind !== 'commit' || facts.proposals[0]?.kind !== 'update')
    throw new Error('Missing update')
  expect(facts.proposals[0].predecessor).toMatchObject({
    identity: old.leaf.credential.identity,
    signaturePublicKey: old.leaf.signaturePublicKey,
  })
  expect(facts.proposals[0].leaf).not.toHaveProperty('credential')
  expect(facts.candidate.leaf(0)?.identity).toEqual(old.leaf.credential.identity)
})

test('a standalone proposal projects as kind proposal', async () => {
  const { aliceGroup, bobGroup } = await twoMemberGroup('incoming-proposal')
  const result = await createProposal({
    context: engineContext(aliceGroup),
    state: engineState(aliceGroup),
    proposal: { proposalType: defaultProposalTypes.remove, remove: { removed: 0 } },
  })
  let seen: IncomingChange | undefined
  await bobGroup.processMessage({
    message: encode(mlsMessageEncoder, result.message),
    commitPolicy: (change) => {
      seen = change
      return 'accept'
    },
  })
  expect(seen).toEqual({
    kind: 'proposal',
    proposal: { kind: 'remove', removed: 0, sender: { kind: 'member', leafIndex: 0 } },
  })
})

test('a commit without a sender reports a null committer', async () => {
  const { aliceGroup } = await twoMemberGroup('incoming-external')
  const facts = incomingFacts(engineState(aliceGroup) as EngineState, {
    kind: 'commit',
    senderLeafIndex: undefined,
    proposals: [
      {
        proposal: {
          proposalType: defaultProposalTypes.external_init,
          externalInit: { kemOutput: new Uint8Array([1]) },
        },
        senderLeafIndex: undefined,
      },
    ],
  })
  expect(toIncomingChange(facts)).toEqual({
    kind: 'commit',
    committer: null,
    proposals: [{ kind: 'externalInit', sender: { kind: 'nonMember' } }],
  })
})

test.each([false, true])(
  'an Add fills a hole and its candidate matches the committed tree (same commit: %s)',
  async (sameCommit) => {
    const { aliceGroup } = await twoMemberGroup('incoming-hole')
    const bobPackage = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
    const withBob = await createCommit({
      context: engineContext(aliceGroup),
      state: engineState(aliceGroup),
      extraProposals: [
        {
          proposalType: defaultProposalTypes.add,
          add: { keyPackage: engineKeyPackage(bobPackage.publicPackage) },
        },
      ],
    })
    const removed = await createCommit({
      context: engineContext(aliceGroup),
      state: withBob.newState,
      extraProposals: [{ proposalType: defaultProposalTypes.remove, remove: { removed: 1 } }],
    })
    const carol = await createKeyPackageBundle({ now: Date.now, identity: randomIdentity() })
    const proposal = {
      proposalType: defaultProposalTypes.add,
      add: { keyPackage: engineKeyPackage(carol.publicPackage) },
    } as const
    const state = sameCommit ? withBob.newState : removed.newState
    const proposals = sameCommit
      ? [proposal, { proposalType: defaultProposalTypes.remove, remove: { removed: 1 } } as const]
      : [proposal]
    const facts = incomingFacts(state as EngineState, {
      kind: 'commit',
      senderLeafIndex: 0,
      proposals: proposals.map((proposal) => ({ proposal, senderLeafIndex: 0 })),
    })
    const committed = await createCommit({
      context: engineContext(aliceGroup),
      state,
      extraProposals: proposals,
    })
    const actual = treeView(committed.newState as EngineState)
    expect(facts.candidate.leafCount).toBe(3)
    expect(facts.candidate.leaf(1)).toEqual(actual.leaf(1))
    expect(
      [...facts.candidate.leaves()].map(({ leafIndex, identity }) => ({ leafIndex, identity })),
    ).toEqual([...actual.leaves()].map(({ leafIndex, identity }) => ({ leafIndex, identity })))
  },
)
