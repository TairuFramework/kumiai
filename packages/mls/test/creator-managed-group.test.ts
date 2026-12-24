import type { MultiKeyIdentity } from '@kokuin/token'
import { normalizeDID } from '@kokuin/token'
import { deriveChainID, hubKeyPairFromSeed, signHubStatement } from '@kumiai/hub-chain'
import {
  createCommit,
  createProposal,
  type DefaultProposal,
  defaultCredentialTypes,
  defaultProposalTypes,
  encode,
  mlsMessageEncoder,
  processMessage as rawProcess,
} from 'ts-mls'
import { describe, expect, test } from 'vitest'

import {
  buildCurrentGroupAnchorExtension,
  HUB_CONTROLLER_EXTENSION_TYPE,
  LEDGER_HEAD_EXTENSION_TYPE,
} from '../src/anchor.js'
import { encodeCapabilityTokens } from '../src/capability-tokens.js'
import { toEngineExtensions } from '../src/engine/extensions.js'
import { exportEngineGroupInfo } from '../src/engine/group-info.js'
import type { NativeState } from '../src/engine/native-state.js'
import { encodeControlEnvelope } from '../src/envelope.js'
import {
  commitInvite,
  commitLedgerEntries,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  exportGroupInfo,
  type GroupHandle,
  joinGroupExternal,
  processWelcome,
  removeMember,
} from '../src/group.js'
import { commitHubHandover } from '../src/group-commit.js'
import { engineContextFor } from '../src/group-handle.js'
import { commitSelfRemovals, proposeSelfRemoval } from '../src/group-lifecycle.js'
import { buildLedgerHeadExtension, extendHead, readLedgerHead } from '../src/head.js'
import { encodeHubControllerChain } from '../src/hub-controller.js'
import { type LedgerEntry, ledgerEntryDigest, signLedgerEntry } from '../src/ledger.js'
import { REMOVAL_ENTRY_TYPE } from '../src/removal-entry.js'
import { type GroupPermission, ROLE_ENTRY_TYPE } from '../src/roster.js'
import type { GroupExtension } from '../src/types.js'
import { fixtureOptions } from './fixtures/capability-tokens.js'
import { fixtureResolveControllerChain } from './fixtures/controller-head.js'
import { identityForGroup, randomIdentity } from './fixtures/device.js'
import { engineContext, engineKeyPackage, engineState, welcomeBytes } from './fixtures/engine.js'
import { publish } from './fixtures/lifecycle-ledger.js'

const GROUP_ID = 'creator-managed-group'

const creator = await randomIdentity()
const manager = await randomIdentity()
const manager2 = await randomIdentity()
const member = await randomIdentity()
const member2 = await randomIdentity()
const outsider = await randomIdentity()

const [genesisKeys, controllerKeys, nextControllerKeys] = [10, 11, 12].map((seed) =>
  hubKeyPairFromSeed(new Uint8Array(32).fill(seed)),
)
if (genesisKeys == null || controllerKeys == null || nextControllerKeys == null)
  throw new Error('expected three hub keys')
const hub = { genesisKey: genesisKeys.publicKey, initialControllerKey: controllerKeys.publicKey }

const NAMES = ['creator', 'manager', 'manager2', 'member', 'member2'] as const
type Name = (typeof NAMES)[number]
type World = Record<Name, GroupHandle>

const bodies = new Map<string, string>()
const joinOptions = {
  resolveControllerChain: fixtureResolveControllerChain,
  resolveLedgerEntries: async (ids: Array<string>) => ids.flatMap((id) => bodies.get(id) ?? []),
}

const refusedByRule = {
  name: 'CommitRejectedError',
  detail: 'policy',
  cause: { message: 'the change breaks a rule of a group managed by its creator' },
}

function dids(...identities: Array<MultiKeyIdentity>): Set<string> {
  return new Set(identities.map(({ id }) => normalizeDID(id)))
}

async function sign(
  identity: MultiKeyIdentity,
  entry: Pick<LedgerEntry, 'type' | 'subject' | 'value'>,
): Promise<string> {
  const token = await signLedgerEntry({ identity, entry: { ...entry, groupID: GROUP_ID } })
  publish(bodies, [token])
  return token
}

function note(issuer: MultiKeyIdentity, subject: MultiKeyIdentity): Promise<string> {
  return sign(issuer, { type: REMOVAL_ENTRY_TYPE, subject: subject.id, value: 'removed' })
}

type RoleParams = {
  issuer: MultiKeyIdentity
  subject: MultiKeyIdentity
  value: GroupPermission
}

function role({ issuer, subject, value }: RoleParams): Promise<string> {
  return sign(issuer, { type: ROLE_ENTRY_TYPE, subject: subject.id, value })
}

function leafOf(group: GroupHandle, identity: MultiKeyIdentity): number {
  const leafIndex = group.findMemberLeafIndex(identity.id)
  if (leafIndex == null) throw new Error('expected a leaf')
  return leafIndex
}

function removing(group: GroupHandle, identity: MultiKeyIdentity): DefaultProposal {
  return {
    proposalType: defaultProposalTypes.remove,
    remove: { removed: leafOf(group, identity) },
  }
}

async function packageFor(identity: MultiKeyIdentity) {
  const bundle = await createKeyPackageBundle(fixtureOptions({ now: Date.now, identity }))
  const adding: DefaultProposal = {
    proposalType: defaultProposalTypes.add,
    add: { keyPackage: engineKeyPackage(bundle.publicPackage) },
  }
  return { bundle, adding }
}

type AddParams = {
  group: GroupHandle
  invitee: MultiKeyIdentity
  permission?: GroupPermission
}

async function add({ group, invitee, permission = 'member' }: AddParams) {
  const identity = identityForGroup(group)
  const { invite } = await createInvite({ group, identity, recipientDID: invitee.id, permission })
  publish(bodies, invite.ledgerEntries)
  const { bundle } = await packageFor(invitee)
  const { newGroup, commitMessage, welcomeMessage } = await commitInvite({
    identity,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity: invitee,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
    options: joinOptions,
  })
  return { group: newGroup, joined, message: commitMessage }
}

async function buildWorld(creatorManaged: boolean): Promise<World> {
  const created = await createGroup(
    fixtureOptions({
      now: Date.now,
      identity: creator,
      groupID: GROUP_ID,
      extensions: [
        buildCurrentGroupAnchorExtension({ creatorDID: creator.id, creatorManaged, hub }),
      ],
      ...joinOptions,
    }),
  )
  let group = created.group
  const joined: Array<GroupHandle> = []
  for (const [invitee, permission] of [
    [manager, 'admin'],
    [manager2, 'admin'],
    [member, 'member'],
    [member2, 'member'],
  ] as const) {
    const added = await add({ group, invitee, permission })
    for (const handle of joined) await handle.processMessage({ message: added.message })
    joined.push(added.joined)
    group = added.group
  }
  const [first, second, third, fourth] = joined
  if (first == null || second == null || third == null || fourth == null)
    throw new Error('expected four joined members')
  return { creator: group, manager: first, manager2: second, member: third, member2: fourth }
}

const managedWorld = await buildWorld(true)
const plainWorld = await buildWorld(false)

function copy(world: World): World {
  return {
    creator: world.creator.clone(),
    manager: world.manager.clone(),
    manager2: world.manager2.clone(),
    member: world.member.clone(),
    member2: world.member2.clone(),
  }
}

function others(world: World, ...except: Array<Name>): Array<GroupHandle> {
  return NAMES.filter((name) => !except.includes(name)).map((name) => world[name])
}

type RawChangeParams = {
  group: GroupHandle
  proposals?: Array<DefaultProposal>
  tokens?: Array<string>
  added?: Array<GroupExtension>
}

async function rawChange({ group, proposals = [], tokens = [], added = [] }: RawChangeParams) {
  const entries = tokens.map(ledgerEntryDigest)
  const extraProposals = [...proposals]
  if (entries.length > 0 || added.length > 0) {
    const current = readLedgerHead(group)
    if (current == null) throw new Error('expected a ledger head')
    const head = buildLedgerHeadExtension(extendHead({ head: current.head, entryIDs: entries }))
    extraProposals.push({
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: {
        extensions: toEngineExtensions([
          ...group
            .extensions()
            .map((ext) => (ext.type === LEDGER_HEAD_EXTENSION_TYPE ? head : ext)),
          ...added,
        ]),
      },
    })
  }
  const result = await createCommit({
    context: engineContext(group),
    state: engineState(group),
    ratchetTreeExtension: true,
    extraProposals,
    ...(entries.length > 0 && { authenticatedData: encodeControlEnvelope({ v: 1, entries }) }),
  })
  return {
    message: encode(mlsMessageEncoder, result.commit),
    state: result.newState,
    welcome: result.welcome == null ? undefined : welcomeBytes(result.welcome.welcome),
  }
}

async function expectRefused(handles: Array<GroupHandle>, message: Uint8Array): Promise<void> {
  for (const handle of handles) {
    const { epoch, removedDIDs } = handle
    await expect(handle.processMessage({ message })).rejects.toMatchObject(refusedByRule)
    expect(handle.epoch).toBe(epoch)
    expect(handle.removedDIDs).toEqual(removedDIDs)
  }
}

async function applyAll(handles: Array<GroupHandle>, message: Uint8Array): Promise<void> {
  for (const handle of handles) {
    const { epoch } = handle
    await handle.processMessage({ message })
    if (handle.findMemberLeafIndex(handle.credential.id) != null)
      expect(handle.epoch).toBe(epoch + 1n)
  }
}

async function removeWithNote(world: World): Promise<World> {
  const removed = await removeMember({
    group: world.manager,
    identity: manager,
    leafIndex: leafOf(world.manager, member),
    ledgerEntries: [await note(manager, member)],
  })
  await applyAll(others(world, 'manager'), removed.commitMessage)
  return { ...world, manager: removed.newGroup }
}

describe('removal by a manager', () => {
  test('a manager removes a member with a note, and every member applies it', async () => {
    const world = await removeWithNote(copy(managedWorld))
    for (const handle of others(world)) expect(handle.removedDIDs).toEqual(dids(member))
    for (const handle of others(world, 'member'))
      expect(handle.findMemberLeafIndex(member.id)).toBeUndefined()
  })

  test('a removal without its note is refused by every member', async () => {
    const world = copy(managedWorld)
    const { message } = await rawChange({
      group: world.manager,
      proposals: [removing(world.manager, member)],
    })
    await expectRefused(others(world, 'manager'), message)
    await expect(
      removeMember({
        group: world.manager,
        identity: manager,
        leafIndex: leafOf(world.manager, member),
      }),
    ).rejects.toMatchObject(refusedByRule)

    const plain = copy(plainWorld)
    const accepted = await rawChange({
      group: plain.manager,
      proposals: [removing(plain.manager, member)],
    })
    await applyAll(others(plain, 'manager'), accepted.message)
  })

  test('a note without its removal is refused by every member', async () => {
    const world = copy(managedWorld)
    const token = await note(manager, member)
    const { message } = await rawChange({ group: world.manager, tokens: [token] })
    await expectRefused(others(world, 'manager'), message)
    await expect(
      commitLedgerEntries({ group: world.manager, identity: manager, tokens: [token] }),
    ).rejects.toMatchObject(refusedByRule)
  })

  test("a manager cannot commit another manager's removal proposal under its own note", async () => {
    const world = copy(managedWorld)
    const proposal = await createProposal({
      context: engineContext(world.manager2),
      state: engineState(world.manager2),
      wireAsPublicMessage: true,
      proposal: removing(world.manager2, member),
    })
    for (const handle of others(world, 'manager2')) {
      const received = await rawProcess({
        context: engineContext(handle),
        state: engineState(handle),
        message: proposal.message,
        callback: () => 'accept',
      })
      Object.assign(engineState(handle).unappliedProposals, received.newState.unappliedProposals)
    }
    const own = await rawChange({
      group: world.manager,
      tokens: [await note(manager, member)],
    })
    await expectRefused(others(world, 'manager', 'manager2'), own.message)

    const matching = await rawChange({
      group: world.manager,
      tokens: [await note(manager2, member)],
    })
    await applyAll(others(world, 'manager', 'manager2'), matching.message)
  })

  test('a removal that a manager sends on its own is refused and does not block later commits', async () => {
    const world = copy(managedWorld)
    const propose = async (group: GroupHandle) => {
      const { message } = await createProposal({
        context: engineContext(group),
        state: engineState(group),
        proposal: removing(group, member),
      })
      return encode(mlsMessageEncoder, message)
    }
    const fromManager = await propose(world.manager)
    await expectRefused(others(world, 'manager'), fromManager)
    for (const handle of others(world, 'manager')) expect(handle.pendingProposals()).toEqual([])

    const later = await rawChange({ group: world.member2 })
    await applyAll(others(world, 'member2'), later.message)

    const fresh = copy(managedWorld)
    const fromCreator = await propose(fresh.creator)
    for (const handle of others(fresh, 'creator')) {
      await handle.processMessage({ message: fromCreator })
      expect(handle.pendingProposals()).toHaveLength(1)
    }
    const { message } = await rawChange({ group: fresh.manager })
    await applyAll(others(fresh, 'creator', 'manager'), message)
    expect(fresh.member2.removedDIDs).toEqual(new Set())
    expect(fresh.member2.findMemberLeafIndex(member.id)).toBeUndefined()
  })

  test('a custom policy that accepts everything does not skip the rule', async () => {
    const world = copy(managedWorld)
    const commitPolicy = () => 'accept' as const
    const { adding } = await packageFor(outsider)
    const { message: removal } = await rawChange({
      group: world.manager,
      proposals: [removing(world.manager, member)],
    })
    const { message: addition } = await rawChange({ group: world.manager, proposals: [adding] })
    for (const message of [removal, addition]) {
      await expect(world.member2.processMessage({ message, commitPolicy })).rejects.toMatchObject(
        refusedByRule,
      )
    }
    const { joined } = await joinWithPolicy({ world, commitPolicy })
    const later = await rawChange({
      group: world.manager,
      proposals: [removing(world.manager, member)],
    })
    await expect(joined.processMessage({ message: later.message })).rejects.toMatchObject(
      refusedByRule,
    )
  })
})

type JoinWithPolicyParams = { world: World; commitPolicy: () => 'accept' }

async function joinWithPolicy({ world, commitPolicy }: JoinWithPolicyParams) {
  const { groupInfo } = await exportGroupInfo({ group: world.creator })
  const { group: joined, commitMessage } = await joinGroupExternal({
    now: Date.now,
    identity: member2,
    groupInfo,
    credential: world.member2.credential,
    resync: true,
    ledgerEntries: world.creator.ledgerTokens,
    options: { ...joinOptions, commitPolicy },
  })
  await applyAll(others(world, 'member2'), commitMessage)
  return { joined }
}

describe('what stays with the creator', () => {
  test('a manager cannot add a device, a removed one or another manager', async () => {
    const world = await removeWithNote(copy(managedWorld))
    for (const invitee of [outsider, member]) {
      const { adding } = await packageFor(invitee)
      const { message } = await rawChange({ group: world.manager, proposals: [adding] })
      await expectRefused([world.creator, world.manager2, world.member2], message)
    }
    const { adding } = await packageFor(outsider)
    const { message } = await rawChange({
      group: world.manager,
      proposals: [adding],
      tokens: [await role({ issuer: manager, subject: outsider, value: 'admin' })],
    })
    await expect(world.member2.processMessage({ message })).rejects.toMatchObject({
      name: 'CommitRejectedError',
      detail: 'invalid',
    })
    await expect(
      createInvite({
        group: world.manager,
        identity: manager,
        recipientDID: outsider.id,
        permission: 'member',
      }),
    ).rejects.toThrow('createInvite: only the creator can invite to this group')

    const other = copy(plainWorld)
    const { message: accepted } = await rawChange({
      group: other.manager,
      proposals: [adding],
      tokens: [await role({ issuer: manager, subject: outsider, value: 'admin' })],
    })
    await applyAll(others(other, 'manager'), accepted)

    const plain = await createInvite({
      group: plainWorld.manager,
      identity: manager,
      recipientDID: outsider.id,
      permission: 'member',
    })
    expect(plain.invite.recipientDID).toBe(outsider.id)
  })

  test('the creator cannot add a removed device again', async () => {
    const world = await removeWithNote(copy(managedWorld))
    await expect(
      createInvite({
        group: world.creator,
        identity: creator,
        recipientDID: member.id,
        permission: 'member',
      }),
    ).rejects.toMatchObject({ name: 'RemovedMemberError', reason: 'REMOVED_MEMBER' })
    const { adding } = await packageFor(member)
    const { message } = await rawChange({ group: world.creator, proposals: [adding] })
    await expectRefused([world.manager, world.manager2, world.member2], message)
  })

  test('a device never holds two leaves, not even through the creator', async () => {
    const world = copy(managedWorld)
    const { adding: again } = await packageFor(member)
    await expect(rawChange({ group: world.creator, proposals: [again] })).rejects.toThrow(
      'signature keys not unique',
    )
    const [{ adding: first }, { adding: second }] = await Promise.all([
      packageFor(outsider),
      packageFor(outsider),
    ])
    await expect(rawChange({ group: world.creator, proposals: [first, second] })).rejects.toThrow(
      'Duplicate signature key',
    )

    const lenient = world.creator.clone()
    const state = engineState(lenient)
    const ratchetTree = state.ratchetTree.slice()
    const node = ratchetTree[leafOf(lenient, member) * 2]
    if (node == null || !('leaf' in node)) throw new Error('expected a leaf node')
    ratchetTree[leafOf(lenient, member) * 2] = {
      ...node,
      leaf: {
        ...node.leaf,
        signaturePublicKey: new Uint8Array(32).fill(7),
        credential: { credentialType: defaultCredentialTypes.basic, identity: new Uint8Array(1) },
      },
    }
    Object.assign(state, { ratchetTree })
    const { message } = await rawChange({ group: lenient, proposals: [again] })
    for (const handle of others(world, 'creator')) {
      const { epoch } = handle
      await expect(handle.processMessage({ message })).rejects.toThrow('signature keys not unique')
      expect(handle.epoch).toBe(epoch)
    }

    const replaced = await rawChange({
      group: world.creator,
      proposals: [removing(world.creator, member), again],
    })
    await applyAll([world.manager, world.manager2, world.member2], replaced.message)
    const leaves = world.manager.listMembers().filter(({ id }) => id === normalizeDID(member.id))
    expect(leaves).toHaveLength(1)
  })

  test('only the creator hands over the hub controller', async () => {
    const world = copy(managedWorld)
    const handover = signHubStatement({
      secretKey: controllerKeys.secretKey,
      statement: {
        kind: 'controllerHandover',
        chainID: deriveChainID(hub.genesisKey),
        epoch: Number(world.manager.epoch),
        controllerKey: nextControllerKeys.publicKey,
        index: 1,
      },
    })
    const added = [
      { type: HUB_CONTROLLER_EXTENSION_TYPE, data: encodeHubControllerChain([handover]) },
    ]
    const { message } = await rawChange({ group: world.manager, added })
    await expectRefused(others(world, 'manager'), message)
    await expect(
      commitHubHandover({ group: world.manager, identity: manager, handover }),
    ).rejects.toMatchObject(refusedByRule)

    const plain = copy(plainWorld)
    const accepted = await rawChange({ group: plain.manager, added })
    await applyAll(others(plain, 'manager'), accepted.message)

    const fromCreator = await commitHubHandover({
      group: world.creator,
      identity: creator,
      handover,
    })
    await applyAll(others(world, 'creator'), fromCreator.commitMessage)
  })

  test('the creator is not removed and does not leave', async () => {
    const world = copy(managedWorld)
    const { message } = await rawChange({
      group: world.manager,
      proposals: [removing(world.manager, creator)],
    })
    await expectRefused(others(world, 'manager'), message)
    const persisted: Array<GroupHandle> = []
    await expect(
      proposeSelfRemoval(world.creator, {
        persist: (handle) => {
          persisted.push(handle)
        },
      }),
    ).rejects.toMatchObject(refusedByRule)
    expect(persisted).toEqual([])
  })

  test('a member that the creator removed can be invited again', async () => {
    const world = copy(managedWorld)
    const removed = await removeMember({
      group: world.creator,
      identity: creator,
      leafIndex: leafOf(world.creator, member),
    })
    await applyAll(others(world, 'creator'), removed.commitMessage)
    expect(removed.newGroup.removedDIDs).toEqual(new Set())
    const again = await add({ group: removed.newGroup, invitee: member })
    await applyAll([world.manager, world.manager2, world.member2], again.message)
    expect(again.joined.epoch).toBe(again.group.epoch)
  })

  test('the creator removes a manager with its demotion, and can appoint it again', async () => {
    const world = copy(managedWorld)
    const leafIndex = leafOf(world.creator, manager)
    const undemoted = await rawChange({
      group: world.creator,
      proposals: [removing(world.creator, manager)],
    })
    await expect(
      world.member2.processMessage({ message: undemoted.message }),
    ).rejects.toMatchObject({ name: 'CommitRejectedError', detail: 'policy' })

    const removed = await removeMember({
      group: world.creator,
      identity: creator,
      leafIndex,
      ledgerEntries: [await role({ issuer: creator, subject: manager, value: 'member' })],
    })
    await applyAll(others(world, 'creator', 'manager'), removed.commitMessage)
    expect(world.member2.roster.roles.get(normalizeDID(manager.id))).toBe('member')
    const again = await add({ group: removed.newGroup, invitee: manager, permission: 'admin' })
    await applyAll([world.manager2, world.member, world.member2], again.message)
  })
})

test('a member leaves by itself without a note and can be added again', async () => {
  const world = copy(managedWorld)
  const { frame } = await proposeSelfRemoval(world.member, { persist: () => {} })
  for (const handle of others(world, 'member')) await handle.processMessage({ message: frame })
  const left = await commitSelfRemovals({ group: world.manager, identity: manager })
  if (left == null) throw new Error('expected a pending request to leave')
  await applyAll([world.creator, world.manager2, world.member2], left.commitMessage)
  expect(world.creator.findMemberLeafIndex(member.id)).toBeUndefined()
  expect(world.creator.removedDIDs).toEqual(new Set())
  const again = await add({ group: world.creator, invitee: member })
  await applyAll([world.manager2, world.member2], again.message)
})

describe('joining', () => {
  test('a member that joins later knows the removed devices', async () => {
    const world = await removeWithNote(copy(managedWorld))
    const { joined, message } = await add({ group: world.creator, invitee: outsider })
    await applyAll([world.manager, world.manager2, world.member2], message)
    expect(joined.removedDIDs).toEqual(dids(member))
  })

  type WelcomeParams = {
    group: GroupHandle
    invitee: MultiKeyIdentity
    proposals?: Array<DefaultProposal>
    tokens?: Array<string>
  }

  async function join({ group, invitee, proposals = [], tokens = [] }: WelcomeParams) {
    const { bundle, adding } = await packageFor(invitee)
    const { welcome } = await rawChange({ group, proposals: [...proposals, adding], tokens })
    if (welcome == null) throw new Error('expected a Welcome')
    return await processWelcome({
      identity: invitee,
      invite: {
        groupID: GROUP_ID,
        recipientDID: invitee.id,
        inviterID: group.credential.id,
        ledgerEntries: [...group.ledgerTokens, ...tokens],
      },
      welcome,
      keyPackageBundle: bundle,
      options: joinOptions,
    })
  }

  test('a Welcome whose tree holds a removed device is refused', async () => {
    const world = copy(managedWorld)
    const tokens = [
      await role({ issuer: creator, subject: outsider, value: 'member' }),
      await note(manager, member),
    ]
    await expect(join({ group: world.creator, invitee: outsider, tokens })).rejects.toThrow(
      'the group still holds a removed device',
    )
    const { group } = await join({
      group: world.creator,
      invitee: outsider,
      tokens,
      proposals: [removing(world.creator, member)],
    })
    expect(group.removedDIDs).toEqual(dids(member))
  })

  test('a Welcome to a group that its creator is not in is refused', async () => {
    const world = copy(managedWorld)
    const tokens = [await role({ issuer: creator, subject: outsider, value: 'member' })]
    await expect(
      join({
        group: world.manager,
        invitee: outsider,
        tokens,
        proposals: [removing(world.manager, creator)],
      }),
    ).rejects.toThrow('the creator is not an admin member of the group')
    const { group } = await join({ group: world.manager, invitee: outsider, tokens })
    expect(group.findMemberLeafIndex(creator.id)).toBeDefined()
  })

  test('a Welcome that only a manager stands behind is refused', async () => {
    const world = copy(managedWorld)
    const tokens = [await role({ issuer: manager, subject: outsider, value: 'member' })]
    await expect(join({ group: world.manager, invitee: outsider, tokens })).rejects.toThrow(
      'the creator gave this device no role in the group',
    )
  })

  test('a removed device that gets a Welcome learns that it was removed', async () => {
    const world = await removeWithNote(copy(managedWorld))
    await expect(join({ group: world.creator, invitee: member })).rejects.toMatchObject({
      name: 'RemovedMemberError',
      groupID: GROUP_ID,
      memberDID: normalizeDID(member.id),
    })
  })

  type RejoinParams = {
    group: GroupHandle
    identity: MultiKeyIdentity
    groupInfo?: Uint8Array
    ledgerEntries?: Array<string>
  }

  async function rejoin({ group, identity, groupInfo, ledgerEntries }: RejoinParams) {
    return await joinGroupExternal({
      now: Date.now,
      identity,
      groupInfo: groupInfo ?? (await exportGroupInfo({ group })).groupInfo,
      credential: { id: identity.id, groupID: GROUP_ID },
      resync: true,
      ledgerEntries,
      options: joinOptions,
    })
  }

  test('the creator, a manager and a member can each rejoin with an external commit', async () => {
    const world = copy(managedWorld)
    for (const [name, identity] of [
      ['creator', creator],
      ['manager', manager],
      ['member', member],
    ] as const) {
      const { group, commitMessage } = await rejoin({
        group: world.member2,
        identity,
        ledgerEntries: world.member2.ledgerTokens,
      })
      await applyAll(others(world, name), commitMessage)
      expect(group.epoch).toBe(world.member2.epoch)
      world[name] = group
    }
    const changed = await removeWithNote(world)
    expect(changed.creator.removedDIDs).toEqual(dids(member))
  })

  test('a removed device cannot rejoin, and gets RemovedMemberError', async () => {
    const world = await removeWithNote(copy(managedWorld))
    const ledgerEntries = world.creator.ledgerTokens
    await expect(
      rejoin({ group: world.creator, identity: member, ledgerEntries }),
    ).rejects.toMatchObject({ name: 'RemovedMemberError', memberDID: normalizeDID(member.id) })
    await expect(
      rejoin({ group: world.creator, identity: member, ledgerEntries: ledgerEntries.slice(0, -1) }),
    ).rejects.toMatchObject({ name: 'LedgerIncompleteError' })
  })

  test('a rejoin to a tree that holds a removed device is refused', async () => {
    const world = copy(managedWorld)
    const token = await note(manager, member)
    const forged = await rawChange({ group: world.manager, tokens: [token] })
    const { groupInfo } = await exportEngineGroupInfo(
      forged.state as NativeState,
      engineContextFor(world.manager),
      encodeCapabilityTokens([]),
    )
    const ledgerEntries = [...world.manager.ledgerTokens, token]
    const params = { group: world.manager, groupInfo }
    await expect(rejoin({ ...params, identity: member2, ledgerEntries })).rejects.toThrow(
      'the group still holds a removed device',
    )
    await expect(rejoin({ ...params, identity: member, ledgerEntries })).rejects.toMatchObject({
      name: 'RemovedMemberError',
    })

    const { group } = await rejoin({ ...params, identity: member2 })
    await expect(group.bootstrapLedger({ tokens: ledgerEntries })).rejects.toThrow(
      'the group still holds a removed device',
    )
    expect(group.ledgerTokens).toEqual([])
    const own = await rejoin({ ...params, identity: member })
    await expect(own.group.bootstrapLedger({ tokens: ledgerEntries })).rejects.toMatchObject({
      name: 'RemovedMemberError',
    })
  })

  test('a rejoin to a group that its creator is not in is refused', async () => {
    const world = copy(managedWorld)
    const forged = await rawChange({
      group: world.manager,
      proposals: [removing(world.manager, creator)],
    })
    const { groupInfo } = await exportEngineGroupInfo(
      forged.state as NativeState,
      engineContextFor(world.manager),
      encodeCapabilityTokens([]),
    )
    await expect(rejoin({ group: world.manager, identity: member2, groupInfo })).rejects.toThrow(
      'the creator is not an admin member of the group',
    )
  })
})
