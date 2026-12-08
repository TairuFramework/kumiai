import { normalizeDID } from '@kokuin/token'
import type { SignedHubStatement } from '@kumiai/hub-chain'
import type { Credential } from 'ts-mls'
import { defaultCredentialTypes, defaultProposalTypes } from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  GROUP_ANCHOR_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
  RESERVED_EXTENSION_TYPE,
} from '../src/anchor.js'
import {
  type CommitPolicyContext,
  defaultCommitPolicy,
  MissingLedgerEntriesError,
} from '../src/policy.js'
import type { GroupPermission, RosterState } from '../src/roster.js'
import type {
  GroupExtension,
  IncomingChange,
  IncomingProposal,
  ProposalSender,
} from '../src/types.js'

const ADMIN_DID = 'did:key:zAdmin'
const MEMBER_DID = 'did:key:zMember'
const THIRD_DID = 'did:key:zThird'
const OUTSIDER_DID = 'did:key:zOutsider'

const ADMIN_LEAF = 0
const MEMBER_LEAF = 1
const THIRD_LEAF = 2

const ANCHOR_BYTES = new Uint8Array([0xf1, 0x00, 0x01, 0x02, 0x03])
const HEAD_BYTES = new Uint8Array([0x01, 0xaa, 0xbb, 0xcc])
const OTHER_HEAD_BYTES = new Uint8Array([0x01, 0xde, 0xad, 0xbe])

function roster(entries: Array<[string, GroupPermission]>): RosterState {
  return { roles: new Map(entries.map(([did, permission]) => [normalizeDID(did), permission])) }
}

function context(overrides: Partial<CommitPolicyContext> = {}): CommitPolicyContext {
  const baseRoster = roster([
    [ADMIN_DID, 'admin'],
    [MEMBER_DID, 'member'],
  ])
  const leaves = new Map<number, string>([
    [ADMIN_LEAF, ADMIN_DID],
    [MEMBER_LEAF, MEMBER_DID],
    [THIRD_LEAF, THIRD_DID],
  ])
  return {
    epoch: 100n,
    baseRoster,
    candidateRoster: baseRoster,
    didOfLeaf: (leafIndex) => leaves.get(leafIndex),
    currentExtensions: controlExtensions(HEAD_BYTES.slice()),
    expectedHeadExtensionData: HEAD_BYTES,
    commitEnactsEntries: false,
    enactedDeviceEntries: [],
    enactsOnlyDeviceEntries: false,
    controllerOf: () => undefined,
    ...overrides,
  }
}

type ProposalInput = IncomingProposal extends infer Proposal
  ? Proposal extends { sender: ProposalSender }
    ? Omit<Proposal, 'sender'>
    : never
  : never

function taggedProposal(proposalType: number): Exclude<ProposalInput, { kind: 'add' | 'update' }> {
  const kinds: Record<number, 'psk' | 'reinit' | 'externalInit' | 'other'> = {
    4: 'psk',
    5: 'reinit',
    6: 'externalInit',
  }
  const kind = kinds[proposalType] ?? 'other'
  return kind === 'other' ? { kind, proposalType } : { kind }
}

function addProposal(did: string): Extract<ProposalInput, { kind: 'add' }> {
  return addProposalWithCredential({
    credentialType: defaultCredentialTypes.basic,
    identity: new TextEncoder().encode(JSON.stringify({ id: did })),
  })
}

function addProposalWithCredential(
  credential: Credential,
): Extract<ProposalInput, { kind: 'add' }> {
  return {
    kind: 'add',
    identity: 'identity' in credential ? credential.identity : new Uint8Array(),
  }
}

function removeProposal(removed: number): Extract<ProposalInput, { kind: 'remove' }> {
  return { kind: 'remove', removed }
}

function gceProposal(
  extensions: Array<GroupExtension>,
): Extract<ProposalInput, { kind: 'groupContextExtensions' }> {
  return { kind: 'groupContextExtensions', extensions }
}

function customProposal(proposalType: number): Extract<ProposalInput, { kind: 'other' }> {
  return { kind: 'other', proposalType }
}

function anchorExtension(bytes: Uint8Array): GroupExtension {
  return { type: GROUP_ANCHOR_EXTENSION_TYPE, data: bytes }
}

function headExtension(bytes: Uint8Array): GroupExtension {
  return { type: LEDGER_HEAD_EXTENSION_TYPE, data: bytes }
}

const EXTRA_EXTENSION_TYPE = 0xf200
const EXTRA_BYTES = new Uint8Array([0x09, 0x08, 0x07])

function extraExtension(bytes: Uint8Array): GroupExtension {
  return { type: EXTRA_EXTENSION_TYPE, data: bytes }
}

function reservedExtension(bytes: Uint8Array): GroupExtension {
  return { type: RESERVED_EXTENSION_TYPE, data: bytes }
}

function controlExtensions(head: Uint8Array): Array<GroupExtension> {
  return [anchorExtension(ANCHOR_BYTES.slice()), headExtension(head)]
}

function withSender<Proposal extends ProposalInput>(
  proposal: Proposal,
  leafIndex: number | undefined,
): Proposal & { sender: ProposalSender } {
  const sender: ProposalSender =
    leafIndex == null ? { kind: 'nonMember' } : { kind: 'member', leafIndex }
  return { ...proposal, sender }
}
function commit(leafIndex: number | undefined, proposals: Array<IncomingProposal>): IncomingChange {
  return {
    kind: 'commit',
    committer: leafIndex == null ? null : { kind: 'member', leafIndex },
    proposals,
  }
}

describe('defaultCommitPolicy', () => {
  test('add is admin-gated', () => {
    const add = addProposal(MEMBER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('remove of a third party is admin-gated', () => {
    const remove = removeProposal(THIRD_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(remove, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('self-removal is allowed for a member', () => {
    const remove = removeProposal(MEMBER_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(remove, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('update is always allowed', () => {
    const update: Extract<ProposalInput, { kind: 'update' }> = {
      kind: 'update',
      leafIndex: MEMBER_LEAF,
      identity: new Uint8Array([1]),
    }
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(update, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('psk and reinit are admin-gated', () => {
    const psk = taggedProposal(defaultProposalTypes.psk)
    const reinit = taggedProposal(defaultProposalTypes.reinit)
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(psk, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(psk, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(reinit, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions accepts an admin re-including the anchor and the expected head', () => {
    const gce = gceProposal(controlExtensions(HEAD_BYTES.slice()))
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('group_context_extensions rejects a mutated anchor', () => {
    const gce = gceProposal([
      anchorExtension(new Uint8Array([0xff, 0xff])),
      headExtension(HEAD_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a list with no anchor extension', () => {
    const gce = gceProposal([headExtension(HEAD_BYTES.slice())])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a list with no head extension', () => {
    const gce = gceProposal([anchorExtension(ANCHOR_BYTES.slice())])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a head the envelope does not account for', () => {
    const gce = gceProposal(controlExtensions(OTHER_HEAD_BYTES))
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions by a member is rejected even when the anchor is intact', () => {
    const gce = gceProposal(controlExtensions(HEAD_BYTES.slice()))
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions accepts moving only the head while every other extension is unchanged', () => {
    const current = [
      anchorExtension(ANCHOR_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
    ]
    const gce = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
      headExtension(OTHER_HEAD_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context({
          currentExtensions: current,
          expectedHeadExtensionData: OTHER_HEAD_BYTES,
        }),
      }),
    ).toBe('accept')
  })

  test('group_context_extensions rejects a correct head move that injects a new extension', () => {
    const current = [anchorExtension(ANCHOR_BYTES.slice()), headExtension(HEAD_BYTES.slice())]
    const gce = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions accepts installing the reserved extension with empty data, but not an unreserved one', () => {
    const current = [anchorExtension(ANCHOR_BYTES.slice()), headExtension(HEAD_BYTES.slice())]
    const installsReserved = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      reservedExtension(new Uint8Array()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(installsReserved, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('accept')

    const installsUnreserved = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(installsUnreserved, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects installing the reserved extension with non-empty data', () => {
    const current = [anchorExtension(ANCHOR_BYTES.slice()), headExtension(HEAD_BYTES.slice())]
    const installsWithData = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      reservedExtension(Uint8Array.from([0x01])),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(installsWithData, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a second copy of an already-installed reserved extension', () => {
    const current = [
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      reservedExtension(new Uint8Array()),
    ]
    const gce = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
      reservedExtension(new Uint8Array()),
      reservedExtension(new Uint8Array()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a correct head move that strips an existing extension', () => {
    const current = [
      anchorExtension(ANCHOR_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
    ]
    const gce = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('group_context_extensions rejects a correct head move that alters another extension', () => {
    const current = [
      anchorExtension(ANCHOR_BYTES.slice()),
      extraExtension(EXTRA_BYTES.slice()),
      headExtension(HEAD_BYTES.slice()),
    ]
    const gce = gceProposal([
      anchorExtension(ANCHOR_BYTES.slice()),
      extraExtension(new Uint8Array([0xbe, 0xef])),
      headExtension(HEAD_BYTES.slice()),
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(gce, undefined)]),
        context: context({ currentExtensions: current, expectedHeadExtensionData: HEAD_BYTES }),
      }),
    ).toBe('reject')
  })

  test('a commit that enacts entries without a group_context_extensions proposal is rejected', () => {
    const add = addProposal(MEMBER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context({ commitEnactsEntries: true }),
      }),
    ).toBe('reject')
  })

  test('an empty commit that enacts entries is rejected', () => {
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, []),
        context: context({ commitEnactsEntries: true }),
      }),
    ).toBe('reject')
  })

  test('a commit enacting entries and moving the head to the expected value is accepted', () => {
    const add = addProposal(MEMBER_DID)
    const gce = gceProposal(controlExtensions(OTHER_HEAD_BYTES.slice()))
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined), withSender(gce, undefined)]),
        context: context({
          commitEnactsEntries: true,
          expectedHeadExtensionData: OTHER_HEAD_BYTES,
        }),
      }),
    ).toBe('accept')
  })

  test('external_init commit accepts a roster member rejoining by removing its own leaf', () => {
    const externalCommit = commit(undefined, [
      withSender(taggedProposal(defaultProposalTypes.external_init), undefined),
      withSender(removeProposal(MEMBER_LEAF), undefined),
    ])
    expect(
      defaultCommitPolicy({
        incoming: externalCommit,
        context: context({ externalCommitDID: MEMBER_DID }),
      }),
    ).toBe('accept')
  })

  test('external_init commit rejects a DID absent from the roster', () => {
    const externalCommit = commit(undefined, [
      withSender(taggedProposal(defaultProposalTypes.external_init), undefined),
      withSender(removeProposal(MEMBER_LEAF), undefined),
    ])
    expect(
      defaultCommitPolicy({
        incoming: externalCommit,
        context: context({ externalCommitDID: OUTSIDER_DID }),
      }),
    ).toBe('reject')
  })

  test('external_init commit rejects any proposal beyond external_init and the self-remove', () => {
    const externalCommit = commit(undefined, [
      withSender(taggedProposal(defaultProposalTypes.external_init), undefined),
      withSender(removeProposal(MEMBER_LEAF), undefined),
      withSender(addProposal(MEMBER_DID), undefined),
    ])
    expect(
      defaultCommitPolicy({
        incoming: externalCommit,
        context: context({ externalCommitDID: MEMBER_DID }),
      }),
    ).toBe('reject')
  })

  test('external_init commit rejects a remove that targets a different leaf', () => {
    const externalCommit = commit(undefined, [
      withSender(taggedProposal(defaultProposalTypes.external_init), undefined),
      withSender(removeProposal(THIRD_LEAF), undefined),
    ])
    expect(
      defaultCommitPolicy({
        incoming: externalCommit,
        context: context({ externalCommitDID: MEMBER_DID }),
      }),
    ).toBe('reject')
  })

  test('an empty commit is a key rotation any member may make', () => {
    expect(defaultCommitPolicy({ incoming: commit(MEMBER_LEAF, []), context: context() })).toBe(
      'accept',
    )
  })

  test('an admin cannot launder a member by-reference remove of a third party', () => {
    const laundered = commit(ADMIN_LEAF, [withSender(removeProposal(THIRD_LEAF), MEMBER_LEAF)])
    expect(defaultCommitPolicy({ incoming: laundered, context: context() })).toBe('reject')
  })

  test('a commit mixing a passing and a failing proposal is rejected', () => {
    const mixed = commit(MEMBER_LEAF, [
      withSender(taggedProposal(defaultProposalTypes.update), undefined),
      withSender(addProposal(MEMBER_DID), undefined),
    ])
    expect(defaultCommitPolicy({ incoming: mixed, context: context() })).toBe('reject')
  })

  test('an unknown proposal type is rejected even for an admin', () => {
    const unknown = commit(ADMIN_LEAF, [withSender(customProposal(0xa0a0), undefined)])
    expect(defaultCommitPolicy({ incoming: unknown, context: context() })).toBe('reject')
  })

  test('a standalone by-reference proposal is gated by its own sender', () => {
    const thirdPartyRemove = {
      kind: 'proposal' as const,
      proposal: withSender(removeProposal(THIRD_LEAF), MEMBER_LEAF),
    }
    expect(defaultCommitPolicy({ incoming: thirdPartyRemove, context: context() })).toBe('reject')

    const selfRemove = {
      kind: 'proposal' as const,
      proposal: withSender(removeProposal(MEMBER_LEAF), MEMBER_LEAF),
    }
    expect(defaultCommitPolicy({ incoming: selfRemove, context: context() })).toBe('accept')

    const update = {
      kind: 'proposal' as const,
      proposal: withSender(customProposal(defaultProposalTypes.update), MEMBER_LEAF),
    }
    expect(defaultCommitPolicy({ incoming: update, context: context() })).toBe('reject')
  })

  test('a standalone external_init is rejected', () => {
    const standalone = {
      kind: 'proposal' as const,
      proposal: withSender(taggedProposal(defaultProposalTypes.external_init), MEMBER_LEAF),
    }
    expect(defaultCommitPolicy({ incoming: standalone, context: context() })).toBe('reject')
  })

  test('the policy never throws, even on an unresolvable sender', () => {
    expect(() =>
      defaultCommitPolicy({
        incoming: commit(undefined, [withSender(addProposal(MEMBER_DID), undefined)]),
        context: context(),
      }),
    ).not.toThrow()
  })

  test('an admin may remove a plain member', () => {
    const remove = removeProposal(MEMBER_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('removing a target still admin in the candidate roster is rejected', () => {
    const roles = roster([
      [ADMIN_DID, 'admin'],
      [THIRD_DID, 'admin'],
    ])
    const remove = removeProposal(THIRD_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context({ baseRoster: roles, candidateRoster: roles }),
      }),
    ).toBe('reject')
  })

  test('removing an admin the same envelope demoted to member is accepted', () => {
    const remove = removeProposal(THIRD_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context({
          baseRoster: roster([
            [ADMIN_DID, 'admin'],
            [THIRD_DID, 'admin'],
          ]),
          candidateRoster: roster([
            [ADMIN_DID, 'admin'],
            [THIRD_DID, 'member'],
          ]),
        }),
      }),
    ).toBe('accept')
  })

  test('an admin cannot self-remove while still admin in the candidate roster', () => {
    const remove = removeProposal(ADMIN_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('an admin may self-remove when the same envelope demotes it to member', () => {
    const remove = removeProposal(ADMIN_LEAF)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(remove, undefined)]),
        context: context({ candidateRoster: roster([[ADMIN_DID, 'member']]) }),
      }),
    ).toBe('accept')
  })

  test('an add is rejected when the candidate roster grants the added DID nothing', () => {
    const add = addProposal(OUTSIDER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('an add is accepted when only the candidate roster grants the added DID', () => {
    const granted = roster([
      [ADMIN_DID, 'admin'],
      [MEMBER_DID, 'member'],
      [OUTSIDER_DID, 'member'],
    ])
    const add = addProposal(OUTSIDER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context({ candidateRoster: granted }),
      }),
    ).toBe('accept')
  })

  test('an add of a DID already on the roster is accepted without a fresh grant', () => {
    const add = addProposal(MEMBER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('accept')
  })

  test('a non-admin add of a granted DID is still rejected', () => {
    const add = addProposal(MEMBER_DID)
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('an add with an empty identity is rejected even if the roster grants it', () => {
    const granted = roster([
      [ADMIN_DID, 'admin'],
      ['', 'member'],
    ])
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(addProposal(''), undefined)]),
        context: context({ candidateRoster: granted }),
      }),
    ).toBe('reject')
  })

  test('an add carrying a non-basic credential is rejected', () => {
    const add = addProposalWithCredential({
      credentialType: defaultCredentialTypes.x509,
      certificates: [],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(add, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('an add whose credential identity is malformed is rejected without throwing', () => {
    const add = addProposalWithCredential({
      credentialType: defaultCredentialTypes.basic,
      identity: new TextEncoder().encode('not json at all'),
    })
    const incoming = commit(ADMIN_LEAF, [withSender(add, undefined)])
    expect(() => defaultCommitPolicy({ incoming, context: context() })).not.toThrow()
    expect(defaultCommitPolicy({ incoming, context: context() })).toBe('reject')
  })

  test('psk and reinit stay admin-gated and read no leaf', () => {
    for (const proposalType of [defaultProposalTypes.psk, defaultProposalTypes.reinit]) {
      const proposal = taggedProposal(proposalType)
      expect(
        defaultCommitPolicy({
          incoming: commit(ADMIN_LEAF, [withSender(proposal, undefined)]),
          context: context(),
        }),
      ).toBe('accept')
      expect(
        defaultCommitPolicy({
          incoming: commit(MEMBER_LEAF, [withSender(proposal, undefined)]),
          context: context(),
        }),
      ).toBe('reject')
    }
  })

  test('admin-as-controller: a device of an admin profile is admin for the commit policy', () => {
    const deviceDID = 'did:key:zDeviceA'
    const profileDID = 'did:kokuin:profileP'
    const psk = taggedProposal(defaultProposalTypes.psk)
    const ctx = context({
      baseRoster: roster([[profileDID, 'admin']]),
      didOfLeaf: (leafIndex) => (leafIndex === ADMIN_LEAF ? deviceDID : undefined),
      controllerOf: (did) => (did === normalizeDID(deviceDID) ? profileDID : undefined),
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(psk, undefined)]),
        context: ctx,
      }),
    ).toBe('accept')
  })

  test('a device of a NON-admin profile is not admin', () => {
    const deviceDID = 'did:key:zDeviceB'
    const nonAdminProfileDID = 'did:kokuin:someoneElse'
    const psk = taggedProposal(defaultProposalTypes.psk)
    const ctx = context({
      baseRoster: roster([[nonAdminProfileDID, 'member']]),
      didOfLeaf: (leafIndex) => (leafIndex === ADMIN_LEAF ? deviceDID : undefined),
      controllerOf: (did) => (did === normalizeDID(deviceDID) ? nonAdminProfileDID : undefined),
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(ADMIN_LEAF, [withSender(psk, undefined)]),
        context: ctx,
      }),
    ).toBe('reject')
  })

  test('a device-only commit head-move by a non-admin sender is accepted', () => {
    const gce = gceProposal(controlExtensions(HEAD_BYTES.slice()))
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(gce, undefined)]),
        context: context({ enactsOnlyDeviceEntries: true }),
      }),
    ).toBe('accept')
  })

  test('a head-move by a non-admin sender is rejected when the commit is not device-only', () => {
    const gce = gceProposal(controlExtensions(HEAD_BYTES.slice()))
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(gce, undefined)]),
        context: context(),
      }),
    ).toBe('reject')
  })

  test('an add matching an enacted device add entry is accepted for a non-admin sender', () => {
    const add = addProposal(OUTSIDER_DID)
    const ctx = context({
      enactedDeviceEntries: [{ subject: normalizeDID(OUTSIDER_DID), op: 'add' }],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(add, undefined)]),
        context: ctx,
      }),
    ).toBe('accept')
  })

  test('an add with no matching enacted device add entry is rejected for a non-admin sender', () => {
    const add = addProposal(OUTSIDER_DID)
    const ctx = context({
      enactedDeviceEntries: [{ subject: normalizeDID(OUTSIDER_DID), op: 'revoke' }],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(add, undefined)]),
        context: ctx,
      }),
    ).toBe('reject')
  })

  test('a remove matching an enacted device revoke entry is accepted for a non-admin sender', () => {
    const remove = removeProposal(THIRD_LEAF)
    const ctx = context({
      enactedDeviceEntries: [{ subject: normalizeDID(THIRD_DID), op: 'revoke' }],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(remove, undefined)]),
        context: ctx,
      }),
    ).toBe('accept')
  })

  test('a remove with no matching enacted device revoke entry is rejected for a non-admin sender', () => {
    const remove = removeProposal(THIRD_LEAF)
    const ctx = context({
      enactedDeviceEntries: [{ subject: normalizeDID(OUTSIDER_DID), op: 'revoke' }],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(remove, undefined)]),
        context: ctx,
      }),
    ).toBe('reject')
  })

  test('the anti-demotion guard still rejects a remove of an admin leaf even with a matching revoke entry', () => {
    const roles = roster([
      [ADMIN_DID, 'admin'],
      [THIRD_DID, 'admin'],
    ])
    const remove = removeProposal(THIRD_LEAF)
    const ctx = context({
      baseRoster: roles,
      candidateRoster: roles,
      enactedDeviceEntries: [{ subject: normalizeDID(THIRD_DID), op: 'revoke' }],
    })
    expect(
      defaultCommitPolicy({
        incoming: commit(MEMBER_LEAF, [withSender(remove, undefined)]),
        context: ctx,
      }),
    ).toBe('reject')
  })
})

describe('MissingLedgerEntriesError', () => {
  test('carries its ids and is an Error', () => {
    const error = new MissingLedgerEntriesError(['entry-a', 'entry-b'])
    expect(error).toBeInstanceOf(Error)
    expect(error.name).toBe('MissingLedgerEntriesError')
    expect(error.ids).toEqual(['entry-a', 'entry-b'])
  })
})

test('lifecycle extension policy pins caller bytes and refuses reserved installation', () => {
  const anchor = anchorExtension(
    new TextEncoder().encode(
      JSON.stringify({
        creatorDID: ADMIN_DID,
        version: 1,
        controller: 'did:kokuin:profile',
        leafLifetime: 86_400,
        trustedGrantLifetime: 2_592_000,
      }),
    ),
  )
  const currentExtensions = [anchor, headExtension(HEAD_BYTES), extraExtension(EXTRA_BYTES)]
  const ctx = context({ currentExtensions })
  const evaluate = (extensions: Array<GroupExtension>) =>
    defaultCommitPolicy({
      incoming: commit(ADMIN_LEAF, [withSender(gceProposal(extensions), undefined)]),
      context: ctx,
    })
  expect(evaluate(currentExtensions)).toBe('accept')
  expect(evaluate([...currentExtensions, reservedExtension(new Uint8Array())])).toBe('reject')
  expect(evaluate([anchor, headExtension(HEAD_BYTES), extraExtension(new Uint8Array([1]))])).toBe(
    'reject',
  )
  expect(evaluate([anchor, headExtension(HEAD_BYTES)])).toBe('reject')
})

test('members refuse every hub-controller change but one valid append', async () => {
  const { hubKeyPairFromSeed, deriveChainID, signHubStatement, encodeSignedHubStatement } =
    await import('@kumiai/hub-chain')
  const { encodeHubControllerChain, HUB_CONTROLLER_EXTENSION_TYPE } = await import(
    '../src/index.js'
  )
  const { encodeGroupAnchor } = await import('../src/anchor.js')
  const filled = (seed: number) => new Uint8Array(32).fill(seed)
  const genesis = hubKeyPairFromSeed(filled(10)).publicKey
  const c0 = hubKeyPairFromSeed(filled(11))
  const c1 = hubKeyPairFromSeed(filled(12))
  const chainID = deriveChainID(genesis)
  const { toB64U } = await import('@sozai/codec')
  const anchor = {
    creatorDID: ADMIN_DID,
    version: 1,
    hubGenesis: toB64U(genesis),
    hubInitialController: toB64U(c0.publicKey),
  }
  const current = [anchorExtension(encodeGroupAnchor(anchor)), headExtension(HEAD_BYTES)]
  const sign = (overrides = {}, signer = c0) =>
    signHubStatement({
      secretKey: signer.secretKey,
      statement: {
        kind: 'controllerHandover',
        chainID,
        epoch: 100,
        controllerKey: c1.publicKey,
        index: 1,
        ...overrides,
      },
    })
  const ext = (entries: Array<SignedHubStatement>) => ({
    type: HUB_CONTROLLER_EXTENSION_TYPE,
    data: encodeHubControllerChain(entries),
  })
  const valid = sign()
  const evaluate = (extensions: Array<GroupExtension>, previous = current) =>
    defaultCommitPolicy({
      incoming: commit(ADMIN_LEAF, [withSender(gceProposal(extensions), undefined)]),
      context: context({ epoch: 100n, currentExtensions: previous }),
    })
  expect(evaluate([...current, ext([valid])])).toBe('accept')
  const signature = valid.signature.slice()
  signature[0] = (signature[0] ?? 0) ^ 1
  const wrongKind = signHubStatement({
    secretKey: c0.secretKey,
    statement: { kind: 'controllerAdoption', chainID, parent: filled(1), child: filled(2), seq: 1 },
  })
  for (const invalid of [
    sign({}, c1),
    sign({ index: 2 }),
    sign({ epoch: 99 }),
    sign({ epoch: 101 }),
    sign({ chainID: deriveChainID(hubKeyPairFromSeed(filled(9)).publicKey) }),
    wrongKind,
    { ...valid, signature },
  ]) {
    expect(evaluate([...current, ext([invalid])])).toBe('reject')
  }
  const second = sign({ epoch: 101, index: 2 }, c1)
  expect(evaluate([...current, ext([valid, second])])).toBe('reject')
  expect(
    evaluate([...current, ext([valid, sign({ index: 2 }, c1)])], [...current, ext([valid])]),
  ).toBe('reject')
  const previous = [...current, ext([sign({ epoch: 99 })])]
  expect(evaluate(current, previous)).toBe('reject')
  expect(evaluate([...current, ext([valid, sign({ index: 2 }, c1)])], previous)).toBe('reject')
  expect(
    evaluate([
      anchorExtension(encodeGroupAnchor({ ...anchor, app: 'changed' })),
      headExtension(HEAD_BYTES),
      ext([valid]),
    ]),
  ).toBe('reject')
  expect(evaluate([...current, ext([valid]), ext([valid])])).toBe('reject')
  expect(evaluate([ext([valid]), ...current])).toBe('reject')
  expect(evaluate([ext([sign({ epoch: 99 })]), ...current], previous)).toBe('reject')
  const entries = []
  let signer = c0
  for (let i = 0; i < 65; i++) {
    const next = hubKeyPairFromSeed(filled(20 + i))
    entries.push(sign({ epoch: i + 36, index: i + 1, controllerKey: next.publicKey }, signer))
    signer = next
  }
  const before = [...current, ext(entries.slice(0, 64))]
  const { concatBytes } = await import('@sozai/bytes')
  const oversized = {
    type: HUB_CONTROLLER_EXTENSION_TYPE,
    data: concatBytes([Uint8Array.of(65), ...entries.map(encodeSignedHubStatement)]),
  }
  expect(evaluate([...current, oversized], before)).toBe('reject')
})
