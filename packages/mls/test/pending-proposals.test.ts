import {
  createProposal,
  defaultProposalTypes,
  leafNodeSources,
  makeCustomExtension,
  type Proposal,
  type ProposalWithSender,
  type UnappliedProposals,
} from 'ts-mls'
import { expect, expectTypeOf, test } from 'vitest'

import { toPendingProposals } from '../src/engine/proposals.js'
import { createGroup, createKeyPackageBundle } from '../src/group.js'
import type { GroupExtension, PendingProposal, ProposalSender } from '../src/index.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { randomIdentity } from './fixtures/device.js'
import {
  engineContext,
  engineKeyPackage,
  engineState,
  restoreFromState,
} from './fixtures/engine.js'

async function soloGroup(groupID: string) {
  const { group } = await createGroup({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
    groupID,
  })
  return group
}

async function withProposal(proposal: Proposal) {
  const group = await soloGroup('pending-proposals')
  const { newState } = await createProposal({
    context: engineContext(group),
    state: engineState(group),
    proposal,
  })
  return restoreFromState({
    state: newState,
    credential: group.credential,
    ledgerEntries: group.ledgerTokens,
  })
}

function customExtension() {
  return makeCustomExtension({ extensionType: 0xf1ff, extensionData: new Uint8Array([1, 2, 3]) })
}

test('a pending remove reports its target and member sender', async () => {
  const handle = await withProposal({ proposalType: 3, remove: { removed: 0 } })
  expect(handle.ownLeafIndex).toBe(0)
  expect(handle.pendingProposals()).toEqual([
    { kind: 'remove', removed: 0, sender: { kind: 'member', leafIndex: 0 } },
  ])
  expectTypeOf(handle.pendingProposals()).toEqualTypeOf<Array<PendingProposal>>()
  expectTypeOf<GroupExtension>().toEqualTypeOf<{ type: number; data: Uint8Array }>()
  expectTypeOf<ProposalSender>().toEqualTypeOf<
    { kind: 'member'; leafIndex: number } | { kind: 'nonMember' }
  >()
})

test('a pending group context extensions proposal reports its extensions', async () => {
  const handle = await withProposal({
    proposalType: defaultProposalTypes.group_context_extensions,
    groupContextExtensions: { extensions: [customExtension()] },
  })
  expect(handle.pendingProposals()).toEqual([
    {
      kind: 'groupContextExtensions',
      extensions: [{ type: 0xf1ff, data: new Uint8Array([1, 2, 3]) }],
      sender: { kind: 'member', leafIndex: 0 },
    },
  ])
})

test('a proposal without a sender leaf is a non-member proposal', () => {
  const entry: ProposalWithSender = {
    proposal: { proposalType: 3, remove: { removed: 8 } },
    senderLeafIndex: undefined,
  }
  expect(toPendingProposals({ ref: entry })).toEqual([
    { kind: 'remove', removed: 8, sender: { kind: 'nonMember' } },
  ])
})

test('psk, reinit and external init map to their kinds', () => {
  const proposals: UnappliedProposals = {
    psk: {
      proposal: {
        proposalType: 4,
        psk: {
          preSharedKeyId: {
            psktype: 1,
            pskId: new Uint8Array([1]),
            pskNonce: new Uint8Array(32),
          },
        },
      },
      senderLeafIndex: 2,
    },
    reinit: {
      proposal: {
        proposalType: 5,
        reinit: { groupId: new Uint8Array([2]), version: 1, cipherSuite: 1, extensions: [] },
      },
      senderLeafIndex: undefined,
    },
    externalInit: {
      proposal: { proposalType: 6, externalInit: { kemOutput: new Uint8Array([3]) } },
      senderLeafIndex: 4,
    },
  }
  expect(toPendingProposals(proposals)).toEqual([
    { kind: 'psk', sender: { kind: 'member', leafIndex: 2 } },
    { kind: 'reinit', sender: { kind: 'nonMember' } },
    { kind: 'externalInit', sender: { kind: 'member', leafIndex: 4 } },
  ])
})

test('unknown proposal types are reported as other', () => {
  const entry: ProposalWithSender = {
    proposal: { proposalType: 0xf0f0, proposalData: new Uint8Array([1]) },
    senderLeafIndex: 3,
  }
  expect(toPendingProposals({ ref: entry })).toEqual([
    { kind: 'other', proposalType: 0xf0f0, sender: { kind: 'member', leafIndex: 3 } },
  ])
})

test('no pending proposals is an empty list', async () => {
  expect(toPendingProposals({})).toEqual([])
  expect((await soloGroup('no-pending-proposals')).pendingProposals()).toEqual([])
})

test('extension data is a copy', async () => {
  const handle = await withProposal({
    proposalType: 7,
    groupContextExtensions: { extensions: [customExtension()] },
  })
  const original = structuredClone(engineState(handle).unappliedProposals)
  const pending = handle.pendingProposals()
  const first = pending[0]
  expect(first?.kind).toBe('groupContextExtensions')
  if (first?.kind !== 'groupContextExtensions') throw new Error('expected extensions')
  const extension = first.extensions[0]
  if (extension == null) throw new Error('expected an extension')
  extension.data.fill(9)
  extension.type = 0
  first.extensions.push({ type: 1, data: new Uint8Array() })
  first.sender.kind = 'nonMember'
  pending.pop()
  expect(engineState(handle).unappliedProposals).toEqual(original)
  expect(handle.pendingProposals()).toEqual([
    {
      kind: 'groupContextExtensions',
      extensions: [{ type: 0xf1ff, data: new Uint8Array([1, 2, 3]) }],
      sender: { kind: 'member', leafIndex: 0 },
    },
  ])
})

test.each([
  {
    name: 'a required_capabilities',
    extension: {
      extensionType: 3 as const,
      extensionData: { extensionTypes: [0xf1ff], proposalTypes: [3], credentialTypes: [1] },
    },
    data: new Uint8Array([2, 0xf1, 0xff, 2, 0, 3, 2, 0, 1]),
  },
  {
    name: 'an external_senders',
    extension: {
      extensionType: 5 as const,
      extensionData: [
        {
          signaturePublicKey: new Uint8Array([9]),
          credential: { credentialType: 1 as const, identity: new Uint8Array([8]) },
        },
      ],
    },
    data: new Uint8Array([6, 1, 9, 0, 1, 1, 8]),
  },
])('$name proposal projects its encoded bytes', ({ extension, data }) => {
  const entry: ProposalWithSender = {
    proposal: { proposalType: 7, groupContextExtensions: { extensions: [extension] } },
    senderLeafIndex: 0,
  }
  expect(toPendingProposals({ ref: entry })).toEqual([
    {
      kind: 'groupContextExtensions',
      extensions: [{ type: extension.extensionType, data }],
      sender: { kind: 'member', leafIndex: 0 },
    },
  ])
})

test('pending proposals follow Object.values order', () => {
  const entry = (removed: number): ProposalWithSender => ({
    proposal: { proposalType: 3, remove: { removed } },
    senderLeafIndex: 0,
  })
  expect(toPendingProposals({ z: entry(9), 2: entry(2), 1: entry(1), a: entry(8) })).toEqual(
    [1, 2, 9, 8].map((removed) => ({
      kind: 'remove',
      removed,
      sender: { kind: 'member', leafIndex: 0 },
    })),
  )
})

test('add and update proposals are reported as other', async () => {
  const bundle = await createKeyPackageBundle({
    resolveControllerChain: fixtureResolveControllerChain,
    now: Date.now,
    identity: await randomIdentity(),
  })
  const proposals: UnappliedProposals = {
    add: {
      proposal: { proposalType: 1, add: { keyPackage: engineKeyPackage(bundle.publicPackage) } },
      senderLeafIndex: 0,
    },
    update: {
      proposal: {
        proposalType: 2,
        update: {
          leafNode: {
            ...engineKeyPackage(bundle.publicPackage).leafNode,
            leafNodeSource: leafNodeSources.update,
          },
        },
      },
      senderLeafIndex: undefined,
    },
  }
  expect(toPendingProposals(proposals)).toEqual([
    { kind: 'other', proposalType: 1, sender: { kind: 'member', leafIndex: 0 } },
    { kind: 'other', proposalType: 2, sender: { kind: 'nonMember' } },
  ])
})

test('a group context extensions proposal with mixed custom and structured data reports encoded bytes', () => {
  const entry: ProposalWithSender = {
    proposal: {
      proposalType: 7,
      groupContextExtensions: {
        extensions: [
          customExtension(),
          {
            extensionType: 3,
            extensionData: { extensionTypes: [0xf1ff], proposalTypes: [3], credentialTypes: [1] },
          },
        ],
      },
    },
    senderLeafIndex: 0,
  }
  expect(toPendingProposals({ ref: entry })).toEqual([
    {
      kind: 'groupContextExtensions',
      extensions: [
        { type: 0xf1ff, data: new Uint8Array([1, 2, 3]) },
        { type: 3, data: new Uint8Array([2, 0xf1, 0xff, 2, 0, 3, 2, 0, 1]) },
      ],
      sender: { kind: 'member', leafIndex: 0 },
    },
  ])
})
