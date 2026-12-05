import { capabilityDigest } from '@kokuin/capability'
import {
  createCommit,
  defaultProposalTypes,
  isDefaultProposal,
  makeCustomExtension,
  unsafeTestingAuthenticationService,
} from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { serializeGroupState } from '../src/group-state.js'
import { engineContext, engineState } from './fixtures/engine.js'
import { agent, pipelineGroup, rawBundle } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.useRealTimers())

test('ts-mls preserves KeyPackage extensions in Add proposals', async () => {
  const { group } = await pipelineGroup({ standard: true })
  const extension = makeCustomExtension({
    extensionType: 0xf103,
    extensionData: new TextEncoder().encode('["proof"]'),
  })
  const bundle = await rawBundle({ group, identity: agent(61), extensions: [extension] })
  const result = await createCommit({
    state: structuredClone(engineState(group)),
    context: { ...engineContext(group), authService: unsafeTestingAuthenticationService },
    wireAsPublicMessage: true,
    extraProposals: [
      { proposalType: defaultProposalTypes.add, add: { keyPackage: bundle.publicPackage } },
    ],
  })
  if (result.commit.wireformat !== 1 || result.commit.publicMessage.content.contentType !== 3)
    throw new Error('Expected public commit')
  const proposal = result.commit.publicMessage.content.commit.proposals[0]
  if (
    proposal?.proposalOrRefType !== 1 ||
    !isDefaultProposal(proposal.proposal) ||
    proposal.proposal.proposalType !== 1
  )
    throw new Error('Expected inline Add')
  expect(proposal.proposal.add.keyPackage.extensions).toContainEqual(extension)
})

test('a bound creator persists its capability token set', async () => {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
  const { group } = await pipelineGroup()
  const serialized = serializeGroupState(group)
  const tokens = JSON.parse(serialized.capabilityTokens) as Array<string>
  expect(tokens.length).toBeGreaterThan(0)
  expect(group.capabilityTokenDigests().sort()).toEqual(tokens.map(capabilityDigest).sort())
})

async function delegatedMember(seed = 61, iat = 100) {
  const { timedBinding } = await import('./fixtures/lifecycle-pipeline.js')
  const { fixtureToken, bindingTokens } = await import('./fixtures/capability-tokens.js')
  const holder = agent(71)
  const identity = agent(seed)
  const parent = fixtureToken(
    (await timedBinding({ identity: holder, iat, exp: iat + 1000 })).capabilityDigest,
  )
  const binding = await timedBinding({ identity, issuer: holder, parent, iat, exp: iat + 500 })
  return { identity, binding, capabilityTokens: bindingTokens(binding) }
}

async function inviteMember(
  group: import('../src/group-handle.js').GroupHandle,
  member: Awaited<ReturnType<typeof delegatedMember>>,
) {
  const { createKeyPackageBundle } = await import('../src/group-credential.js')
  const { createInvite, commitInvite } = await import('../src/group-commit.js')
  const { processWelcome } = await import('../src/group-welcome.js')
  const bundle = await createKeyPackageBundle({
    now: Date.now,
    identity: member.identity,
    controller: member.binding,
    capabilityTokens: member.capabilityTokens,
  })
  const { invite } = await createInvite({
    group,
    identity: agent(41),
    recipientDID: member.identity.id,
    permission: 'member',
  })
  const result = await commitInvite({
    now: Date.now,
    group,
    invite,
    keyPackage: bundle.publicPackage,
  })
  const joined = await processWelcome({
    identity: member.identity,
    invite: result.invite,
    welcome: result.welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries: group.resolveLedgerEntries },
  })
  return { ...result, joined: joined.group, bundle }
}

function historicalClock() {
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(150_000)
}

test('Add carries the delegated closure only in its KeyPackage; peers and Welcome agree', async () => {
  historicalClock()
  const { group: initial, tokens } = await pipelineGroup({ standard: true })
  const existing = await inviteMember(initial, await delegatedMember(51))
  const group = existing.newGroup
  const member = await delegatedMember()
  const receiver = existing.joined
  const added = await inviteMember(group, member)
  const { engineKeyPackage } = await import('./fixtures/engine.js')
  const extension = engineKeyPackage(added.bundle.publicPackage).extensions.find(
    (item) => item.extensionType === 0xf103,
  )
  expect(extension?.extensionData).toEqual(
    new TextEncoder().encode(JSON.stringify(member.capabilityTokens)),
  )
  expect(added.carriedTokens).toEqual([])
  const { ledgerEntryDigest } = await import('../src/ledger.js')
  for (const token of added.newGroup.ledgerTokens) tokens.set(ledgerEntryDigest(token), token)
  await receiver.processMessage({ message: added.commitMessage })
  expect(receiver.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
  expect(added.joined.capabilityTokenDigests().sort()).toEqual(
    receiver.capabilityTokenDigests().sort(),
  )
})

test('a KeyPackage without its closure is refused with capability-missing', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const member = await delegatedMember()
  const bundle = await rawBundle({
    group,
    identity: member.identity,
    binding: member.binding,
    extensions: [],
  })
  const { createInvite, commitInvite } = await import('../src/group-commit.js')
  const { publicPackageBytes } = await import('./fixtures/engine.js')
  const { invite } = await createInvite({
    group,
    identity: agent(41),
    recipientDID: member.identity.id,
    permission: 'member',
  })
  await expect(
    commitInvite({
      now: Date.now,
      group,
      invite,
      keyPackage: publicPackageBytes(bundle.publicPackage),
    }),
  ).rejects.toMatchObject({ reason: 'capability-missing' })
})

test('renewal carries new tokens; missing and uncited companions reject atomically', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const added = await inviteMember(group, await delegatedMember())
  const renewal = await delegatedMember(61, 140)
  const { renewLeaf } = await import('../src/group-lifecycle.js')
  const result = await renewLeaf({
    now: Date.now,
    group: added.joined,
    binding: renewal.binding,
    capabilityTokens: renewal.capabilityTokens,
  })
  expect(result.carriedTokens.length).toBeGreaterThan(0)
  const { restoreGroupState } = await import('../src/group-state.js')
  const serialized = serializeGroupState(result.newGroup)
  const restored = await restoreGroupState({ serialized })
  expect([...restored.capabilityTokenHistory.keys()]).toEqual([
    ...result.newGroup.capabilityTokenHistory.keys(),
  ])
  const history = JSON.parse(serialized.capabilityTokenHistory) as Array<[string, Array<string>]>
  const historicalToken = history.find(([, tokens]) => tokens.length > 0)?.[1]
  if (historicalToken == null) throw new Error('Missing token history')
  historicalToken[0] = `${historicalToken[0]}x`
  await expect(
    restoreGroupState({
      serialized: { ...serialized, capabilityTokenHistory: JSON.stringify(history) },
    }),
  ).rejects.toMatchObject({ reason: 'capability-missing' })
  const missing = added.newGroup.clone()
  await expect(
    missing.processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => result.carriedTokens.slice(1),
    }),
  ).rejects.toMatchObject({ reason: 'binding', cause: { reason: 'capability-missing' } })
  expect(missing.epoch).toBe(added.newGroup.epoch)
  const extra = await delegatedMember(81)
  await expect(
    added.newGroup.clone().processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => [...result.carriedTokens, ...extra.capabilityTokens],
    }),
  ).rejects.toMatchObject({ reason: 'binding', cause: { reason: 'capability-invalid' } })
  await added.newGroup.processMessage({
    message: result.commitMessage,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  expect(added.newGroup.capabilityTokenDigests().sort()).toEqual(
    result.newGroup.capabilityTokenDigests().sort(),
  )
  const { commitWithEntries } = await import('../src/group-commit.js')
  const path = await commitWithEntries({
    group: result.newGroup,
    proposals: [],
    enacted: [],
    requireAdmin: false,
  })
  expect(path.carriedTokens).toEqual([])
})

test('restore rehashes tokens and member removal drops unreferenced closure tokens', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const added = await inviteMember(group, await delegatedMember())
  const { restoreGroupState } = await import('../src/group-state.js')
  const serialized = serializeGroupState(added.newGroup)
  const restored = await restoreGroupState({ serialized })
  expect(restored.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
  const tokens = JSON.parse(serialized.capabilityTokens) as Array<string>
  tokens[0] = `${tokens[0]}x`
  await expect(
    restoreGroupState({ serialized: { ...serialized, capabilityTokens: JSON.stringify(tokens) } }),
  ).rejects.toMatchObject({ reason: 'capability-missing' })
  const { removeMember } = await import('../src/group-membership.js')
  const index = restored.findMemberLeafIndex(agent(61).id)
  if (index == null) throw new Error('Missing member')
  const removed = await removeMember({ group: restored, leafIndex: index })
  expect(removed.newGroup.capabilityTokenDigests()).toEqual([])
  await added.joined.processMessage({ message: removed.commitMessage })
  expect(added.joined.capabilityTokenDigests()).toEqual([])
})

test('a lagging peer applies add then remove with the epoch token sets', async () => {
  historicalClock()
  const { group, tokens } = await pipelineGroup({ standard: true })
  const first = await inviteMember(group, await delegatedMember())
  const second = await inviteMember(first.newGroup, await delegatedMember(81))
  const { removeMember } = await import('../src/group-membership.js')
  const index = second.newGroup.findMemberLeafIndex(agent(81).id)
  if (index == null) throw new Error('Missing member')
  const removed = await removeMember({ group: second.newGroup, leafIndex: index })
  const { ledgerEntryDigest } = await import('../src/ledger.js')
  for (const token of second.newGroup.ledgerTokens) tokens.set(ledgerEntryDigest(token), token)
  await first.joined.processMessage({ message: second.commitMessage })
  await first.joined.processMessage({ message: removed.commitMessage })
  expect(first.joined.capabilityTokenDigests().sort()).toEqual(
    removed.newGroup.capabilityTokenDigests().sort(),
  )
})

test('PrivateMessage commits reject token fields in the control envelope', async () => {
  const { group } = await pipelineGroup({ standard: true })
  const { encodeControlEnvelope } = await import('../src/envelope.js')
  const { encode, mlsMessageEncoder } = await import('ts-mls')
  const result = await createCommit({
    state: structuredClone(engineState(group)),
    context: engineContext(group),
    authenticatedData: encodeControlEnvelope({ v: 1, tokens: [] }),
  })
  await expect(
    group.processMessage({ message: encode(mlsMessageEncoder, result.commit) }),
  ).rejects.toMatchObject({ reason: 'capability-invalid' })
  expect(group.epoch).toBe(0n)
})

test('an external replacement admits a delegated credential from its signed envelope', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const member = await delegatedMember()
  const added = await inviteMember(group, member)
  const renewal = await delegatedMember(61, 140)
  const { exportGroupInfo } = await import('../src/group-info.js')
  const { joinGroupExternal } = await import('../src/group-welcome.js')
  const { groupInfo } = await exportGroupInfo({ group: added.newGroup })
  const result = await joinGroupExternal({
    now: Date.now,
    identity: renewal.identity,
    groupInfo,
    credential: added.joined.credential,
    controller: renewal.binding,
    capabilityTokens: [...added.newGroup.capabilityTokens.values()],
    ledgerEntries: added.newGroup.ledgerTokens,
    resync: true,
    options: { capabilityTokens: renewal.capabilityTokens },
  })
  await added.newGroup.processMessage({ message: result.commitMessage })
  expect(result.group.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
})
