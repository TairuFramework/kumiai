import type { MultiKeyIdentity } from '@kokuin/token'
import { normalizeDID } from '@kokuin/token'
import {
  buildCurrentGroupAnchorExtension,
  commitInvite,
  createGroup,
  createInvite,
  createKeyPackageBundle,
  type GroupHandle,
  type GroupPermission,
  ledgerEntryDigest,
  processWelcome,
  REMOVAL_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
} from '@kumiai/mls'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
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

async function createWorld() {
  const creator = await randomDeviceIdentity()
  const { group } = await createGroup({
    now: Date.now,
    identity: creator,
    groupID: GROUP_ID,
    extensions: [
      buildCurrentGroupAnchorExtension({ creatorDID: creator.id, creatorManaged: true }),
    ],
  })
  const manager = await add({ group, creator, permission: 'admin' })
  const member = await add({ group: manager.group, creator, permission: 'member' })
  await manager.joined.processMessage({ message: member.message })
  return { manager, member }
}

function portFor(identity: MultiKeyIdentity, handle: GroupHandle) {
  return createGroupMLS({
    access: simpleHandleAccess({ handle: () => handle, adopt: vi.fn() }),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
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
  const { newGroup } = await removeMember({
    group: manager.joined,
    identity: manager.identity,
    leafIndex,
    ledgerEntries: [
      await signLedgerEntry({
        identity: manager.identity,
        entry: {
          type: REMOVAL_ENTRY_TYPE,
          groupID: GROUP_ID,
          subject: member.identity.id,
          value: 'removed',
        },
      }),
    ],
  })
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
