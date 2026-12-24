import { createProposal, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'
import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { type NativeState as EngineState, nativeState } from '../src/engine/native-state.js'
import { commitWithEntries } from '../src/group-commit.js'
import { renewLeaf } from '../src/group-lifecycle.js'
import { commitSelfRemovals, proposeSelfRemoval } from '../src/index.js'
import {
  fixtureCarriedTokens,
  fixtureLookup,
  fixtureOptions,
} from './fixtures/capability-tokens.js'
import { identityForGroup } from './fixtures/device.js'
import { reconstructGroup as deriveGroup, engineContext, engineState } from './fixtures/engine.js'
import {
  agent,
  lowLevelWelcome,
  pipelineGroup,
  rawCommit,
  timedBinding,
} from './fixtures/lifecycle-pipeline.js'

beforeEach(() => vi.spyOn(Date, 'now').mockReturnValue(150_000))
afterEach(() => vi.restoreAllMocks())

async function pair(peerIat = 100) {
  const setup = await pipelineGroup()
  const peer = await agent(51)
  const fixture = await lowLevelWelcome({
    group: setup.group,
    identity: peer,
    binding: await timedBinding({ identity: peer, iat: peerIat, exp: 200 }),
  })
  return { ...fixture, identity: setup.identity, peer, tokens: setup.tokens }
}

test('selfRemovalCommittedByAnotherMemberKeepsSender', async () => {
  const { author, joined, peer, tokens } = await pair(120)
  const target = joined.ownLeafIndex
  const epoch = joined.epoch
  const withoutProposal = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group: author,
    state: structuredClone(engineState(author)) as EngineState,
  })
  const proposal = await proposeSelfRemoval(joined, { persist: () => {} })
  expect(proposal.epoch).toBe(epoch)
  expect(joined.epoch).toBe(epoch)
  const expected = {
    kind: 'remove',
    removed: target,
    sender: { kind: 'member', leafIndex: target },
  }
  expect(joined.pendingProposals()).toEqual([expected])
  await author.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
    message: proposal.frame,
  })
  expect(author.pendingProposals()).toEqual([expected])
  const snapshot = structuredClone(engineState(author))
  const committing = commitSelfRemovals({ group: author, identity: identityForGroup(author) })
  await expect(committing).resolves.toMatchObject({ epoch: epoch + 1n })
  const result = await committing
  expect(result).not.toBeNull()
  if (result == null) throw new Error('Missing commit')
  expect(result.epoch).toBe(epoch + 1n)
  expect(engineState(author)).toEqual(snapshot)
  expect(result.newGroup.findMemberLeafIndex(peer.id)).toBeUndefined()
  expect(result.newGroup.listMembers().map(({ id }) => id)).toEqual([author.credential.id])
  for (const held of result.newGroup.ledger) tokens.set(held.entryID, held.token)
  expect(result.newGroup.registry.controllers.values().next().value?.timeFloor).toBe(120)
  let recorded: unknown
  await joined.processMessage({
    resolveCarriedTokens: async () => result.carriedTokens,
    message: result.commitMessage,
    commitPolicy: (incoming) => {
      recorded = incoming
      return 'accept'
    },
  })
  expect(recorded).toMatchObject({
    kind: 'commit',
    committer: { kind: 'member', leafIndex: author.ownLeafIndex },
    proposals: [
      {
        kind: 'remove',
        removed: target,
        sender: { kind: 'member', leafIndex: target },
      },
      { kind: 'groupContextExtensions' },
    ],
  })
  expect(engineState(joined).groupActiveState.kind).toBe('removedFromGroup')
  await expect(
    withoutProposal.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
    }),
  ).rejects.toMatchObject({
    name: 'CommitRejectedError',
    detail: 'invalid',
  })
  expect(
    await commitSelfRemovals({
      group: result.newGroup,
      identity: identityForGroup(result.newGroup),
    }),
  ).toBeNull()
})

test('leaversCommitEachOthersSelfRemoval', async () => {
  const { author, joined } = await pair()
  const epoch = author.epoch
  const authorLeaf = author.ownLeafIndex
  const joinedLeaf = joined.ownLeafIndex
  const authorProposal = await proposeSelfRemoval(author, { persist: () => {} })
  const joinedProposal = await proposeSelfRemoval(joined, { persist: () => {} })
  await author.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(joinedProposal.frame),
    message: joinedProposal.frame,
  })
  await joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(authorProposal.frame),
    message: authorProposal.frame,
  })
  expect(author.pendingProposals()).toHaveLength(2)
  expect(joined.pendingProposals()).toHaveLength(2)

  const result = await commitSelfRemovals({ group: author, identity: identityForGroup(author) })
  if (result == null) throw new Error('Missing commit')
  expect(result.epoch).toBe(epoch + 1n)
  expect(result.newGroup.listMembers().map(({ id }) => id)).toEqual([author.credential.id])
  let recorded: unknown
  await expect(
    joined.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
      commitPolicy: (incoming) => {
        recorded = incoming
        return 'accept'
      },
    }),
  ).resolves.toBeNull()
  expect(recorded).toMatchObject({
    kind: 'commit',
    committer: { kind: 'member', leafIndex: authorLeaf },
    proposals: [
      {
        kind: 'remove',
        removed: joinedLeaf,
        sender: { kind: 'member', leafIndex: joinedLeaf },
      },
    ],
  })
  expect(engineState(joined).groupActiveState.kind).toBe('removedFromGroup')
  expect(result.newGroup.pendingProposals()).toEqual([])

  const reproposal = await proposeSelfRemoval(result.newGroup, { persist: () => {} })
  expect(reproposal.epoch).toBe(epoch + 1n)
  expect(result.newGroup.pendingProposals()).toEqual([
    {
      kind: 'remove',
      removed: authorLeaf,
      sender: { kind: 'member', leafIndex: authorLeaf },
    },
  ])
  const snapshot = structuredClone(engineState(result.newGroup))
  await expect(
    commitSelfRemovals({ group: result.newGroup, identity: identityForGroup(result.newGroup) }),
  ).resolves.toBeNull()
  expect(engineState(result.newGroup)).toEqual(snapshot)
  expect(engineState(result.newGroup).groupActiveState.kind).toBe('active')
  await expect(result.newGroup.encrypt({ plaintext: new Uint8Array([1]) })).rejects.toMatchObject({
    name: 'UsageError',
    message: 'Cannot send application message with unapplied proposals',
  })
})

test('onlyOwnSelfRemovalReturnsNull', async () => {
  const { joined } = await pair()
  await proposeSelfRemoval(joined, { persist: () => {} })
  const snapshot = structuredClone(engineState(joined))
  await expect(
    commitSelfRemovals({ group: joined, identity: identityForGroup(joined) }),
  ).resolves.toBeNull()
  expect(engineState(joined)).toEqual(snapshot)
})

test('forgedSelfRemovalRefused', async () => {
  const { author, joined } = await pair()
  const target = author.ownLeafIndex
  const sender = joined.ownLeafIndex
  expect(sender).not.toBe(target)
  const proposal = { proposalType: defaultProposalTypes.remove, remove: { removed: target } }
  const forgedProposal = await createProposal({
    context: engineContext(joined),
    state: engineState(joined),
    proposal,
  })
  const snapshot = structuredClone(engineState(author))
  const forgedCommit = await rawCommit({ group: joined, proposals: [proposal] })
  await expect(
    author.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, forgedCommit.commit)),
      message: encode(mlsMessageEncoder, forgedCommit.commit),
    }),
  ).rejects.toMatchObject({
    name: 'CommitRejectedError',
    detail: 'invalid',
    senderLeafIndex: sender,
    proposals: [{ kind: 'remove', removed: target, sender: { kind: 'member', leafIndex: sender } }],
  })
  expect(engineState(author)).toEqual(snapshot)
  await expect(
    author.processMessage({
      resolveCarriedTokens: async () =>
        fixtureCarriedTokens(encode(mlsMessageEncoder, forgedProposal.message)),
      message: encode(mlsMessageEncoder, forgedProposal.message),
    }),
  ).rejects.toMatchObject({ name: 'CommitRejectedError', detail: 'invalid' })
  expect(engineState(author)).toEqual(snapshot)
  expect(author.findMemberLeafIndex(author.credential.id)).toBe(target)
  const forgedPending = await deriveGroup({
    capabilityTokens: [...fixtureLookup().held.values()],
    group: joined,
    state: forgedProposal.newState as EngineState,
  })
  const pendingSnapshot = structuredClone(engineState(forgedPending))
  expect(forgedPending.pendingProposals()).toEqual([
    {
      kind: 'remove',
      removed: target,
      sender: { kind: 'member', leafIndex: sender },
    },
  ])
  expect(
    await commitSelfRemovals({ group: forgedPending, identity: identityForGroup(forgedPending) }),
  ).toBeNull()
  expect(engineState(forgedPending)).toEqual(pendingSnapshot)
})

test('staleEpochProposalIgnored', async () => {
  const { author, joined, identity, peer } = await pair()
  const proposal = await proposeSelfRemoval(joined, { persist: () => {} })
  const publicProposal = await createProposal({
    context: engineContext(joined),
    state: engineState(joined),
    wireAsPublicMessage: true,
    proposal: {
      proposalType: defaultProposalTypes.remove,
      remove: { removed: joined.ownLeafIndex },
    },
  })
  const advanced = await renewLeaf(
    fixtureOptions({
      identity: identityForGroup(author),
      now: Date.now,
      group: author,
      binding: await timedBinding({ identity, iat: 150, exp: 250 }),
    }),
  )
  const snapshot = structuredClone(engineState(advanced.newGroup))
  const persist = vi.fn()
  for (const frame of [proposal.frame, encode(mlsMessageEncoder, publicProposal.message)]) {
    await expect(
      advanced.newGroup.processMessage({
        resolveCarriedTokens: async () => fixtureCarriedTokens(frame),
        message: frame,
        persist,
      }),
    ).resolves.toBeNull()
  }
  expect(persist).not.toHaveBeenCalled()
  expect(engineState(advanced.newGroup)).toEqual(snapshot)
  expect(advanced.newGroup.epoch).toBe(proposal.epoch + 1n)
  expect(advanced.newGroup.pendingProposals()).toEqual([])
  expect(
    await commitSelfRemovals({
      group: advanced.newGroup,
      identity: identityForGroup(advanced.newGroup),
    }),
  ).toBeNull()
  expect(advanced.newGroup.findMemberLeafIndex(peer.id)).toBe(joined.ownLeafIndex)
})

test('twoSelfRemovalsOneCommit', async () => {
  const first = await pair()
  const third = await agent(61)
  const second = await lowLevelWelcome({
    group: first.author,
    identity: third,
    binding: await timedBinding({ identity: third, iat: 100, exp: 200 }),
  })
  await first.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(second.message),
    message: second.message,
  })
  const epoch = second.author.epoch
  const proposals = await Promise.all([
    proposeSelfRemoval(first.joined, { persist: () => {} }),
    proposeSelfRemoval(second.joined, { persist: () => {} }),
  ])
  for (const proposal of proposals) {
    await second.author.processMessage({
      resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
      message: proposal.frame,
    })
  }
  const [firstProposal, secondProposal] = proposals
  if (firstProposal == null || secondProposal == null) throw new Error('Missing proposal')
  await first.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(secondProposal.frame),
    message: secondProposal.frame,
  })
  await second.joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(firstProposal.frame),
    message: firstProposal.frame,
  })
  const expected = second.author.pendingProposals()
  expect(
    expected.map(({ sender }) => (sender.kind === 'member' ? sender.leafIndex : undefined)).sort(),
  ).toEqual([first.joined.ownLeafIndex, second.joined.ownLeafIndex].sort())
  const result = await commitSelfRemovals({
    group: second.author,
    identity: identityForGroup(second.author),
  })
  if (result == null) throw new Error('Missing commit')
  expect(result.epoch).toBe(epoch + 1n)
  expect(result.newGroup.listMembers().map(({ id }) => id)).toEqual([first.identity.id])
  for (const leaver of [first.joined, second.joined]) {
    let recorded: unknown
    await leaver.processMessage({
      resolveCarriedTokens: async () => result.carriedTokens,
      message: result.commitMessage,
      commitPolicy: (incoming) => {
        recorded = incoming
        return 'accept'
      },
    })
    expect(recorded).toMatchObject({
      kind: 'commit',
      proposals: expected.map((entry) => {
        if (entry.kind !== 'remove' || entry.sender.kind !== 'member') {
          throw new Error('Expected member removal')
        }
        return entry
      }),
    })
    expect(engineState(leaver).groupActiveState.kind).toBe('removedFromGroup')
  }
})

test('an unrelated commit excludes pending self-removal', async () => {
  const { author, joined, peer } = await pair()
  const proposal = await proposeSelfRemoval(joined, { persist: () => {} })
  await author.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(proposal.frame),
    message: proposal.frame,
  })
  expect(author.pendingProposals()).toHaveLength(1)
  const result = await commitWithEntries({
    identity: identityForGroup(author),
    group: author,
    proposals: [],
    enacted: [],
    requireAdmin: false,
  })
  await joined.processMessage({
    resolveCarriedTokens: async () => fixtureCarriedTokens(result.commit),
    message: result.commit,
  })
  expect(engineState(joined).groupActiveState.kind).toBe('active')
  expect(joined.findMemberLeafIndex(peer.id)).toBeDefined()
  expect(Object.values(nativeState(nativeState(result.state)).unappliedProposals)).toHaveLength(0)
})
