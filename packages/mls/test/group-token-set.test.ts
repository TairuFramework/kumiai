import { capabilityDigest } from '@kokuin/capability'
import {
  createCommit,
  createGroupInfoWithExternalPubAndRatchetTree,
  decode,
  defaultProposalTypes,
  encode,
  isDefaultProposal,
  makeCustomExtension,
  mlsMessageDecoder,
  mlsMessageEncoder,
  protocolVersions,
  unsafeTestingAuthenticationService,
  wireformats,
} from 'ts-mls'
import { afterEach, expect, test, vi } from 'vitest'

import { CAPABILITY_TOKENS_EXTENSION_TYPE } from '../src/anchor.js'
import { decodeCapabilityTokens, encodeCapabilityTokens } from '../src/capability-tokens.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import { commitInvite, commitWithEntries, createInvite } from '../src/group-commit.js'
import { createKeyPackageBundle } from '../src/group-credential.js'
import type { GroupHandle } from '../src/group-handle.js'
import { exportGroupInfo } from '../src/group-info.js'
import { renewLeaf } from '../src/group-lifecycle.js'
import { removeMember } from '../src/group-membership.js'
import { restoreGroupState, serializeGroupState } from '../src/group-state.js'
import { joinGroupExternal, processWelcome } from '../src/group-welcome.js'
import { ledgerEntryDigest } from '../src/ledger.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import type { DelegatedMember } from './fixtures/delegated-member.js'
import { delegatedMember } from './fixtures/delegated-member.js'
import { identityForGroup } from './fixtures/device.js'
import {
  engineContext,
  engineKeyPackage,
  engineState,
  publicPackageBytes,
} from './fixtures/engine.js'
import { agent, pipelineGroup, rawBundle } from './fixtures/lifecycle-pipeline.js'

afterEach(() => vi.useRealTimers())

test('ts-mls preserves KeyPackage extensions in Add proposals', async () => {
  const { group } = await pipelineGroup({ standard: true })
  const extension = makeCustomExtension({
    extensionType: 0xf103,
    extensionData: new TextEncoder().encode('["proof"]'),
  })
  const bundle = await rawBundle({ group, identity: await agent(61), extensions: [extension] })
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

async function inviteMember(group: GroupHandle, member: DelegatedMember) {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: member.identity,
    controller: member.binding,
    capabilityTokens: member.capabilityTokens,
  })
  const { invite } = await createInvite({
    group,
    identity: await agent(41),
    recipientDID: member.identity.id,
    ...(group.anchor.controller == null ? { permission: 'member' as const } : {}),
  })
  const result = await commitInvite({
    identity: identityForGroup(group),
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
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      resolveLedgerEntries: group.resolveLedgerEntries,
    },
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
  const extension = engineKeyPackage(added.bundle.publicPackage).extensions.find(
    (item) => item.extensionType === 0xf103,
  )
  expect(extension?.extensionData).toEqual(
    new TextEncoder().encode(JSON.stringify(member.capabilityTokens)),
  )
  expect(added.carriedTokens).toEqual([])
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
  const { invite } = await createInvite({
    group,
    identity: await agent(41),
    recipientDID: member.identity.id,
    ...(group.anchor.controller == null ? { permission: 'member' as const } : {}),
  })
  await expect(
    commitInvite({
      identity: identityForGroup(group),
      now: Date.now,
      group,
      invite,
      keyPackage: publicPackageBytes(bundle.publicPackage),
    }),
  ).rejects.toMatchObject({ detail: 'capability-missing' })
})

test('renewal carries new tokens; missing and uncited companions reject atomically', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const added = await inviteMember(group, await delegatedMember())
  const renewal = await delegatedMember(61, 140)
  const result = await renewLeaf({
    identity: identityForGroup(added.joined),
    now: Date.now,
    group: added.joined,
    binding: renewal.binding,
    capabilityTokens: renewal.capabilityTokens,
  })
  expect(result.carriedTokens.length).toBeGreaterThan(0)
  const serialized = serializeGroupState(result.newGroup)
  const restored = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized,
  })
  expect([...restored.capabilityTokenHistory.keys()]).toEqual([
    ...result.newGroup.capabilityTokenHistory.keys(),
  ])
  const history = JSON.parse(serialized.capabilityTokenHistory) as Array<[string, Array<string>]>
  const historicalToken = history.find(([, tokens]) => tokens.length > 0)?.[1]
  if (historicalToken == null) throw new Error('Missing token history')
  historicalToken[0] = `${historicalToken[0]}x`
  await expect(
    restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...serialized, capabilityTokenHistory: JSON.stringify(history) },
    }),
  ).rejects.toMatchObject({ detail: 'capability-missing' })
  const missing = added.newGroup.clone()
  await expect(
    missing.processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => result.carriedTokens.slice(1),
    }),
  ).rejects.toMatchObject({ detail: 'binding', cause: { detail: 'capability-missing' } })
  expect(missing.epoch).toBe(added.newGroup.epoch)
  const extra = await delegatedMember(81)
  await expect(
    added.newGroup.clone().processMessage({
      message: result.commitMessage,
      resolveCarriedTokens: async () => [...result.carriedTokens, ...extra.capabilityTokens],
    }),
  ).rejects.toMatchObject({ detail: 'binding', cause: { detail: 'capability-invalid' } })
  await added.newGroup.processMessage({
    message: result.commitMessage,
    resolveCarriedTokens: async () => result.carriedTokens,
  })
  expect(added.newGroup.capabilityTokenDigests().sort()).toEqual(
    result.newGroup.capabilityTokenDigests().sort(),
  )
  const path = await commitWithEntries({
    identity: identityForGroup(result.newGroup),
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
  const serialized = serializeGroupState(added.newGroup)
  const restored = await restoreGroupState({
    resolveControllerChain: fixtureResolveControllerChain,
    serialized,
  })
  expect(restored.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
  const tokens = JSON.parse(serialized.capabilityTokens) as Array<string>
  tokens[0] = `${tokens[0]}x`
  await expect(
    restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...serialized, capabilityTokens: JSON.stringify(tokens) },
    }),
  ).rejects.toMatchObject({ detail: 'capability-missing' })
  const index = restored.findMemberLeafIndex((await agent(61)).id)
  if (index == null) throw new Error('Missing member')
  const removed = await removeMember({
    identity: identityForGroup(restored),
    group: restored,
    leafIndex: index,
  })
  expect(removed.newGroup.capabilityTokenDigests()).toEqual([])
  await added.joined.processMessage({ message: removed.commitMessage })
  expect(added.joined.capabilityTokenDigests()).toEqual([])
})

test('a lagging peer applies add then remove with the epoch token sets', async () => {
  historicalClock()
  const { group, tokens } = await pipelineGroup({ standard: true })
  const first = await inviteMember(group, await delegatedMember())
  const second = await inviteMember(first.newGroup, await delegatedMember(81))
  const index = second.newGroup.findMemberLeafIndex((await agent(81)).id)
  if (index == null) throw new Error('Missing member')
  const removed = await removeMember({
    identity: identityForGroup(second.newGroup),
    group: second.newGroup,
    leafIndex: index,
  })
  for (const token of second.newGroup.ledgerTokens) tokens.set(ledgerEntryDigest(token), token)
  await first.joined.processMessage({ message: second.commitMessage })
  await first.joined.processMessage({ message: removed.commitMessage })
  expect(first.joined.capabilityTokenDigests().sort()).toEqual(
    removed.newGroup.capabilityTokenDigests().sort(),
  )
})

test('PrivateMessage commits reject token fields in the control envelope', async () => {
  const { group } = await pipelineGroup({ standard: true })
  const result = await createCommit({
    state: structuredClone(engineState(group)),
    context: engineContext(group),
    authenticatedData: encodeControlEnvelope({ v: 1, tokens: [] }),
  })
  await expect(
    group.processMessage({ message: encode(mlsMessageEncoder, result.commit) }),
  ).rejects.toMatchObject({ detail: 'capability-invalid' })
  expect(group.epoch).toBe(0n)
})

test('an external replacement admits a delegated credential from its signed envelope', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const member = await delegatedMember()
  const added = await inviteMember(group, member)
  const renewal = await delegatedMember(61, 140)
  const { groupInfo } = await exportGroupInfo({ group: added.newGroup })
  const result = await joinGroupExternal({
    now: Date.now,
    identity: renewal.identity,
    groupInfo,
    credential: added.joined.credential,
    controller: renewal.binding,
    ledgerEntries: added.newGroup.ledgerTokens,
    resync: true,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: renewal.capabilityTokens,
    },
  })
  await added.newGroup.processMessage({ message: result.commitMessage })
  expect(result.group.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
})

test.each([true, false])(
  'external bootstrap rejects uncited tokens with ledgerEntries=%s',
  async (withLedger) => {
    historicalClock()
    const { group } = await pipelineGroup({ standard: true })
    const added = await inviteMember(group, await delegatedMember())
    const renewal = await delegatedMember(61, 140)
    const extra = await delegatedMember(81)
    const groupInfo = await groupInfoWithTokens(added.newGroup, [
      ...added.newGroup.capabilityTokens.values(),
      ...extra.capabilityTokens,
    ])
    await expect(
      joinGroupExternal({
        now: Date.now,
        identity: renewal.identity,
        groupInfo,
        credential: added.joined.credential,
        controller: renewal.binding,
        ...(withLedger ? { ledgerEntries: added.newGroup.ledgerTokens } : {}),
        resync: true,
        options: {
          resolveControllerChain: fixtureResolveControllerChain,
          capabilityTokens: renewal.capabilityTokens,
        },
      }),
    ).rejects.toMatchObject({ detail: 'capability-invalid' })
  },
)

async function groupInfoWithTokens(
  group: GroupHandle,
  tokens?: Array<string>,
): Promise<Uint8Array> {
  const groupInfo = await createGroupInfoWithExternalPubAndRatchetTree(
    engineState(group),
    tokens == null
      ? []
      : [
          makeCustomExtension({
            extensionType: CAPABILITY_TOKENS_EXTENSION_TYPE,
            extensionData: encodeCapabilityTokens(tokens),
          }),
        ],
    engineContext(group).cipherSuite,
  )
  return encode(mlsMessageEncoder, {
    version: protocolVersions.mls10,
    wireformat: wireformats.mls_group_info,
    groupInfo,
  })
}

test('exported delegated GroupInfo contains exactly the current capability closure', async () => {
  historicalClock()
  const { group } = await pipelineGroup()
  const added = await inviteMember(group, await delegatedMember())
  const { groupInfo } = await exportGroupInfo({ group: added.newGroup })
  const message = decode(mlsMessageDecoder, groupInfo)
  if (message?.wireformat !== wireformats.mls_group_info) throw new Error('Expected GroupInfo')
  const extension = message.groupInfo.extensions.find(
    (item) => item.extensionType === CAPABILITY_TOKENS_EXTENSION_TYPE,
  )
  expect(extension).toBeDefined()
  if (!(extension?.extensionData instanceof Uint8Array)) throw new Error('Missing token extension')
  expect(decodeCapabilityTokens(extension.extensionData).map(capabilityDigest).sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
  const result = await joinGroupExternal({
    options: { resolveControllerChain: fixtureResolveControllerChain },
    now: Date.now,
    identity: await agent(61),
    groupInfo,
    credential: added.joined.credential,
    controller: (await delegatedMember()).binding,
    ledgerEntries: added.newGroup.ledgerTokens,
    resync: true,
  })
  await added.newGroup.processMessage({ message: result.commitMessage })
  expect(result.group.capabilityTokenDigests().sort()).toEqual(
    added.newGroup.capabilityTokenDigests().sort(),
  )
})

test.each(['tampered', 'stripped', 'uncited'] as const)(
  'external GroupInfo refuses a %s capability closure',
  async (kind) => {
    historicalClock()
    const { group } = await pipelineGroup()
    const member = await delegatedMember()
    const added = await inviteMember(group, member)
    const tokens = [...added.newGroup.capabilityTokens.values()]
    const extra = await delegatedMember(81)
    const carried =
      kind === 'stripped'
        ? undefined
        : kind === 'tampered'
          ? tokens.map((token, index) => (index === 0 ? `${token}x` : token))
          : [...tokens, ...extra.capabilityTokens]
    const groupInfo = await groupInfoWithTokens(added.newGroup, carried)
    await expect(
      joinGroupExternal({
        options: { resolveControllerChain: fixtureResolveControllerChain },
        now: Date.now,
        identity: member.identity,
        groupInfo,
        credential: added.joined.credential,
        controller: member.binding,
        ledgerEntries: added.newGroup.ledgerTokens,
        resync: true,
      }),
    ).rejects.toMatchObject({
      detail: kind === 'stripped' ? 'capability-missing' : 'capability-invalid',
    })
  },
)

test('external join without ledger entries prunes the replaced leaf closure', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const old = await delegatedMember()
  const added = await inviteMember(group, old)
  const fresh = await delegatedMember(61, 140)
  const { groupInfo } = await exportGroupInfo({ group: added.newGroup })
  const joined = await joinGroupExternal({
    now: Date.now,
    identity: fresh.identity,
    credential: added.joined.credential,
    groupInfo,
    controller: fresh.binding,
    resync: true,
    options: {
      resolveControllerChain: fixtureResolveControllerChain,
      capabilityTokens: fresh.capabilityTokens,
    },
  })
  expect(joined.group.capabilityTokenDigests().sort()).toEqual(
    fresh.capabilityTokens.map(capabilityDigest).sort(),
  )
})

test('restore rejects an uncited token in a retained historical epoch', async () => {
  historicalClock()
  const { group } = await pipelineGroup({ standard: true })
  const added = await inviteMember(group, await delegatedMember())
  const fresh = await delegatedMember(61, 140)
  const renewed = await renewLeaf({
    identity: identityForGroup(added.joined),
    now: Date.now,
    group: added.joined,
    binding: fresh.binding,
    capabilityTokens: fresh.capabilityTokens,
  })
  const serialized = serializeGroupState(renewed.newGroup)
  const extra = await delegatedMember(81)
  const history = [...renewed.newGroup.capabilityTokenHistory].map(([epoch, tokens]) => [
    String(epoch),
    [...tokens.values(), ...extra.capabilityTokens],
  ])
  expect(history.length).toBeGreaterThan(0)
  await expect(
    restoreGroupState({
      resolveControllerChain: fixtureResolveControllerChain,
      serialized: { ...serialized, capabilityTokenHistory: JSON.stringify(history) },
    }),
  ).rejects.toMatchObject({ detail: 'capability-invalid' })
})
