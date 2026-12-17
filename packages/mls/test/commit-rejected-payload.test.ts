import {
  type ClientState,
  contentTypes,
  createCommit,
  createProposal,
  createUpdateProposal,
  defaultProposalTypes,
  encode,
  type MlsContext,
  mlsMessageEncoder,
  type Proposal,
  wireformats,
} from 'ts-mls'
import { describe, expect, test, vi } from 'vitest'

import { incomingFacts, toIncomingChange } from '../src/engine/incoming.js'
import type { NativeState as EngineState } from '../src/engine/native-state.js'
import * as receive from '../src/engine/receive.js'
import { treeView } from '../src/engine/tree.js'
import {
  CommitRejectedError,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  processWelcome,
} from '../src/group.js'
import { serializeGroupState } from '../src/group-state.js'
import type { CommitPolicy, IncomingChange, KeyPackageBytes } from '../src/index.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import * as lifecycle from '../src/lifecycle.js'
import type { Invite } from '../src/types.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineKeyPackage, engineState } from './fixtures/engine.js'

async function twoMemberGroup(groupID: string, bobOptions?: { commitPolicy?: CommitPolicy }) {
  const alice = await randomIdentity()
  const bob = await randomIdentity()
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
    resolveControllerChain: fixtureResolveControllerChain,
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
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: bob,
  })
  const added = await commitInvite({
    identity: identityForGroup(created),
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
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries,
      ...bobOptions,
    },
  })
  return { alice, bob, aliceGroup: added.newGroup, bobGroup, resolveLedgerEntries, publish }
}

async function addCommitBytes(
  group: GroupHandle,
  keyPackage: KeyPackageBytes,
): Promise<Uint8Array> {
  const result = await createCommit({
    context: engineContext(group) as MlsContext,
    state: engineState(group) as ClientState,
    extraProposals: [
      {
        proposalType: defaultProposalTypes.add,
        add: { keyPackage: engineKeyPackage(keyPackage) },
      },
    ] as Array<Proposal>,
  })
  return encode(mlsMessageEncoder, result.commit)
}

describe('CommitRejectedError carries the rejected commit', () => {
  test('the default policy path captures proposals and the sender leaf index', async () => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('rejected-payload-default')
    const carol = await randomIdentity()
    const carolKP = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const bobCommit = await addCommitBytes(bobGroup, carolKP.publicPackage)

    expect.assertions(4)
    try {
      await aliceGroup.processMessage({ message: bobCommit })
    } catch (error) {
      expect(error).toBeInstanceOf(CommitRejectedError)
      const rejected = error as CommitRejectedError
      expect(rejected.proposals).toHaveLength(1)
      expect(rejected.proposals[0]?.kind).toBe('add')
      expect(rejected.senderLeafIndex).toBe(1)
    }
  })

  test('a rejected commit reports kumiai proposals and leaves state unchanged', async () => {
    const commitPolicy = () => 'reject' as const
    const { alice, aliceGroup, bobGroup, publish } = await twoMemberGroup(
      'rejected-payload-caller',
      { commitPolicy },
    )

    const carol = await randomIdentity()
    const carolKP = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: carol,
    })
    const { invite: carolInvite } = await createInvite({
      group: aliceGroup,
      identity: alice,
      recipientDID: carol.id,
      permission: 'member',
    })
    publish(carolInvite)
    const addedCarol = await commitInvite({
      identity: identityForGroup(aliceGroup),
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
      expect(rejected.proposals).toHaveLength(2)
      expect(rejected.proposals[0]?.kind).toBe('add')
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
  const third = await randomIdentity()
  const thirdBundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: third,
  })
  const { invite } = await createInvite({
    group: setup.aliceGroup,
    identity: alice,
    recipientDID: third.id,
    permission: 'member',
  })
  publish(invite)
  const added = await commitInvite({
    identity: identityForGroup(setup.aliceGroup),
    now: Date.now,
    group: setup.aliceGroup,
    keyPackage: thirdBundle.publicPackage,
    invite,
  })
  await bobGroup.processMessage({ message: added.commitMessage })
  const aliceGroup = added.newGroup
  const carol = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
  })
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
    const bobPackage = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
    })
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
    const carol = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: await randomIdentity(),
    })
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

test.each(['policy', 'postApply'] as const)(
  'a %s rejection clears fresh secrets before installation',
  async (stage) => {
    const { aliceGroup, bobGroup } = await twoMemberGroup('fresh-rejected-state')
    const before = engineState(aliceGroup)
    const shared = before.keySchedule.senderDataSecret.slice()
    const fresh = new Uint8Array([19, 23, 41])
    const candidate = {
      ...before,
      keySchedule: { ...before.keySchedule, exporterSecret: fresh },
    } as EngineState
    const member = await randomIdentity()
    const bundle = await createKeyPackageBundle({
      resolveControllerChain: fixtureResolveControllerChain,
      now: Date.now,
      identity: member,
    })
    const message = await addCommitBytes(bobGroup, bundle.publicPackage)
    const process = vi.spyOn(receive, 'processFrame').mockResolvedValue({
      kind: 'newState',
      actionTaken: stage === 'policy' ? 'reject' : 'accept',
      newState: candidate,
      consumed: [],
      aad: new Uint8Array(),
      senderLeafIndex: 1,
    })
    const gate = vi.spyOn(lifecycle, 'prepareLifecycleGate').mockResolvedValue({
      check: async () => {},
      postApply: async () => {
        throw new Error('post apply refused')
      },
    })
    try {
      await expect(aliceGroup.processMessage({ message })).rejects.toBeInstanceOf(
        CommitRejectedError,
      )
      expect([...fresh]).toEqual([0, 0, 0])
      expect(engineState(aliceGroup)).toBe(before)
      expect(before.keySchedule.senderDataSecret).toEqual(shared)
    } finally {
      process.mockRestore()
      gate.mockRestore()
    }
  },
)
