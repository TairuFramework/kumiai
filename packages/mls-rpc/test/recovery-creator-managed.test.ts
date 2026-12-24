import type { MultiKeyIdentity } from '@kokuin/token'
import { normalizeDID } from '@kokuin/token'
import {
  buildCurrentGroupAnchorExtension,
  commitInvite,
  confirmationTag,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type GroupPermission,
  ledgerEntryDigest,
  processWelcome,
  REMOVAL_ENTRY_TYPE,
  type RemoveMemberResult,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import type { GroupMLS } from '@kumiai/rpc'
import { expect, test, vi } from 'vitest'

import { simpleHandleAccess } from '../src/access.js'
import { createGroupMLS, createLedgerEntrySlot } from '../src/mls.js'
import type { RecoveryCandidate } from '../src/recovery.js'

const GROUP_ID = 'creator-managed-recovery'

const published = new Map<string, string>()
const resolveLedgerEntries = async (ids: Array<string>) =>
  ids.flatMap((id) => published.get(id) ?? [])

type AddParams = {
  group: GroupHandle
  creator: MultiKeyIdentity
  permission: GroupPermission
}

async function add({ group, creator, permission }: AddParams) {
  const identity = await randomDeviceIdentity()
  const { invite } = await createInvite({
    group,
    identity: creator,
    recipientDID: identity.id,
    permission,
  })
  for (const token of invite.ledgerEntries) published.set(ledgerEntryDigest(token), token)
  const bundle = await createKeyPackageBundle({ now: Date.now, identity })
  const { newGroup, commitMessage, welcomeMessage } = await commitInvite({
    identity: creator,
    now: Date.now,
    group,
    keyPackage: bundle.publicPackage,
    invite,
  })
  const { group: joined } = await processWelcome({
    identity,
    invite,
    welcome: welcomeMessage,
    keyPackageBundle: bundle,
    options: { resolveLedgerEntries },
  })
  return { identity, joined, group: newGroup, message: commitMessage }
}

type CreateWorldParams = { creatorManaged?: boolean; firstRole?: GroupPermission }

async function createWorld({ creatorManaged = true, firstRole = 'admin' }: CreateWorldParams = {}) {
  const creator = await randomDeviceIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity: creator,
    groupID: GROUP_ID,
    resolveLedgerEntries,
    extensions: [
      buildCurrentGroupAnchorExtension({
        creatorDID: creator.id,
        ...(creatorManaged ? { creatorManaged } : {}),
      }),
    ],
  })
  const manager = await add({ group, creator, permission: firstRole })
  const member = await add({ group: manager.group, creator, permission: 'member' })
  await manager.joined.processMessage({ message: member.message })
  return { creator: { identity: creator, joined: member.group }, manager, member }
}

function portFor(identity: MultiKeyIdentity, handle: GroupHandle) {
  let held = handle
  return createGroupMLS({
    access: simpleHandleAccess({
      handle: () => held,
      adopt: (next) => {
        held = next
      },
    }),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
}

type Member = { identity: MultiKeyIdentity; joined: GroupHandle }

type RemoveParams = { by: Member; member: Member }

async function remove({ by, member }: RemoveParams) {
  const leafIndex = by.joined.findMemberLeafIndex(member.identity.id)
  if (leafIndex == null) throw new Error('expected a leaf')
  const note = await signLedgerEntry({
    identity: by.identity,
    entry: {
      type: REMOVAL_ENTRY_TYPE,
      groupID: GROUP_ID,
      subject: member.identity.id,
      value: 'removed',
    },
  })
  published.set(ledgerEntryDigest(note), note)
  return await removeMember({
    group: by.joined,
    identity: by.identity,
    leafIndex,
    ledgerEntries: [note],
  })
}

type ApplyRemovalParams = { requester: GroupMLS; removal: RemoveMemberResult }

async function applyRemoval({ requester, removal }: ApplyRemovalParams) {
  const { commitMessage, newGroup } = removal
  expect(
    await requester.processCommit({
      commit: commitMessage,
      context: { resolveLedgerEntries: async () => newGroup.ledgerTokens },
    }),
  ).toMatchObject({ advanced: true })
}

type AnswerParams = { requester: GroupMLS; responder: GroupMLS; requestID: string }

async function answer({ requester, responder, requestID }: AnswerParams) {
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const sealed = await responder.sealGroupInfo(request)
  return { request, pending: await requester.applyRecovery({ sealed, requestID }) }
}

type JudgeParams = AnswerParams & { voter: GroupMLS }

async function judgeConfirmation({ requester, responder, requestID, voter }: JudgeParams) {
  const { request, pending } = await answer({ requester, responder, requestID })
  if (pending == null || 'renewalRequired' in pending) throw new Error('expected a candidate')
  const bound = { position: '000000000009', commitDigest: 'digest' }
  await pending.confirmationKey(bound)
  expect(await voter.processCommit({ commit: pending.commit, context: {} })).toMatchObject({
    advanced: true,
  })
  const { epoch, key } = await voter.confirmationKey(bound)
  const sealed = await voter.sealRecoveryVerdict({
    request,
    verdict: {
      groupID: GROUP_ID,
      requestID,
      ...bound,
      verdict: 'confirmed',
      epoch,
      tag: confirmationTag({ key, requestID }),
    },
  })
  const opened = await requester.openRecoveryVerdict({ sealed, requestID })
  if (opened == null) throw new Error('expected a verdict')
  return await pending.judgeVerdict(opened)
}

test('a member of a creator-managed group recovers with the full ledger', async () => {
  const { manager, member } = await createWorld()
  const requester = portFor(member.identity, member.joined)
  const responder = portFor(manager.identity, manager.joined)
  const requestID = 'member'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  const pending = await requester.applyRecovery({
    sealed: await responder.sealGroupInfo(request),
    requestID,
  })
  if (pending == null || 'renewalRequired' in pending) throw new Error('expected a candidate')
  const { group } = pending as RecoveryCandidate
  expect(group.ledgerTokens).toEqual(manager.joined.ledgerTokens)
  expect(await group.isLedgerComplete()).toBe(true)
})

test('a removed device that recovers learns that it was removed', async () => {
  const { manager, member } = await createWorld()
  const leafIndex = manager.joined.findMemberLeafIndex(member.identity.id)
  if (leafIndex == null) throw new Error('expected a leaf')
  const { newGroup } = await remove({ by: manager, member })
  const requester = portFor(member.identity, member.joined)
  const responder = portFor(manager.identity, newGroup)
  const requestID = 'removed'
  const request = await requester.createRecoveryRequest({ purpose: 'rejoin', requestID })
  await expect(responder.sealGroupInfo(request)).rejects.toMatchObject({ reason: 'not-a-member' })

  const answersAnyway = vi.spyOn(newGroup, 'findMemberLeafIndex').mockReturnValue(leafIndex)
  const sealed = await responder.sealGroupInfo(request)
  answersAnyway.mockRestore()
  await expect(requester.applyRecovery({ sealed, requestID })).rejects.toMatchObject({
    name: 'RemovedMemberError',
    groupID: GROUP_ID,
    memberDID: normalizeDID(member.identity.id),
  })
})

test('a removed phone with an old state cannot answer a desktop that skipped its removal', async () => {
  const { creator, manager, member } = await createWorld()
  await remove({ by: manager, member })
  const { pending } = await answer({
    requester: portFor(creator.identity, creator.joined),
    responder: portFor(member.identity, member.joined),
    requestID: 'phone',
  })
  expect(pending).toBeNull()
})

test('a manager with an old state cannot answer a desktop that applied a removal', async () => {
  const { creator, manager, member } = await createWorld()
  const removal = await remove({ by: manager, member })
  const requester = portFor(creator.identity, creator.joined)
  await applyRemoval({ requester, removal })

  const requestID = 'desktop'
  const outdated = portFor(manager.identity, manager.joined)
  const { request, pending } = await answer({ requester, responder: outdated, requestID })
  expect(pending).toBeNull()
  const current = portFor(manager.identity, removal.newGroup)
  const sealed = await current.sealGroupInfo(request)
  expect(await requester.applyRecovery({ sealed, requestID })).toMatchObject({
    epoch: Number(removal.newGroup.epoch) + 1,
  })
})

test.each([
  ['a phone does not count while the group has a manager', 'admin', 'advisory'],
  ['a phone counts in a group without managers', 'member', 'authoritative'],
] as const)('the confirmation of %s', async (_label, firstRole, standing) => {
  const { creator, manager, member } = await createWorld({ firstRole })
  const requester = portFor(creator.identity, creator.joined)
  const responder = portFor(manager.identity, manager.joined)
  const voter = portFor(member.identity, member.joined)
  expect(await judgeConfirmation({ requester, responder, requestID: 'vote', voter })).toBe(standing)
})

test('the confirmation of a manager counts', async () => {
  const { creator, manager, member } = await createWorld()
  const responder = portFor(manager.identity, manager.joined)
  expect(
    await judgeConfirmation({
      requester: portFor(member.identity, member.joined),
      responder: portFor(creator.identity, creator.joined),
      requestID: 'vote',
      voter: responder,
    }),
  ).toBe('authoritative')
})

test('lists the responders that a member trusts', async () => {
  const managed = await createWorld()
  const listed = async ({ identity, joined }: Member) =>
    await portFor(identity, joined).trustedResponders?.()
  const creatorDID = normalizeDID(managed.creator.identity.id)
  const managerDID = normalizeDID(managed.manager.identity.id)
  expect(await listed(managed.member)).toEqual([creatorDID, managerDID])

  const single = await createWorld({ firstRole: 'member' })
  expect(await listed(single.creator)).toEqual(
    single.creator.joined.listMembers().map(({ id }) => normalizeDID(id)),
  )

  const plain = await createWorld({ creatorManaged: false })
  expect(await listed(plain.creator)).toBeNull()
})

test('an incomplete ledger does not turn an ordinary member into a trusted responder', async () => {
  const { creator, member } = await createWorld()
  vi.spyOn(member.joined, 'isLedgerComplete').mockResolvedValue(false)
  vi.spyOn(member.joined, 'roster', 'get').mockReturnValue({
    roles: new Map([[normalizeDID(creator.identity.id), 'admin']]),
  })
  expect(await portFor(member.identity, member.joined).trustedResponders?.()).toEqual([
    normalizeDID(creator.identity.id),
  ])
})

test('an ordinary member answers in a group without the setting', async () => {
  const { creator, member } = await createWorld({ creatorManaged: false })
  const { pending } = await answer({
    requester: portFor(creator.identity, creator.joined),
    responder: portFor(member.identity, member.joined),
    requestID: 'plain',
  })
  expect(pending).toMatchObject({ epoch: Number(creator.joined.epoch) + 1 })
})
