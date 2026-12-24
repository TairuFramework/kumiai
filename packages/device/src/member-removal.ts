import type { CryptoProvider } from '@kokuin/crypto'
import { type MultiKeyIdentity, normalizeDID } from '@kokuin/token'
import {
  type CommitLedgerEntriesResult,
  type GroupHandle,
  isGroupCreator,
  REMOVAL_ENTRY_TYPE,
  ROLE_ENTRY_TYPE,
  removeMember,
  signLedgerEntry,
  verifyLedgerEntry,
} from '@kumiai/mls'

import type { RemoveParams } from './device-types.js'
import { DeviceErrors } from './error-registry.js'

export type BuildMemberRemovalParams = {
  group: GroupHandle
  identity: MultiKeyIdentity
  memberDID: string
  input: RemoveParams
  crypto?: CryptoProvider
}
type RemovalEntriesParams = Omit<BuildMemberRemovalParams, 'memberDID'> & { subject: string }

async function suppliedFor({ group, input, crypto, subject }: RemovalEntriesParams) {
  const verified = await Promise.all(
    (input.ledgerEntries ?? []).map((token) => verifyLedgerEntry({ token, crypto })),
  )
  return verified
    .filter((item) => item != null)
    .filter(
      ({ entry }) => entry.groupID === group.groupID && normalizeDID(entry.subject) === subject,
    )
}

async function demotionFor(params: RemovalEntriesParams): Promise<Array<string>> {
  const { group, identity, subject } = params
  if (group.roster.roles.get(subject) !== 'admin') return []
  const role = (await suppliedFor(params)).findLast(({ entry }) => entry.type === ROLE_ENTRY_TYPE)
  if (role?.entry.value === 'member') return []
  return [
    await signLedgerEntry({
      identity,
      entry: { type: ROLE_ENTRY_TYPE, groupID: group.groupID, subject, value: 'member' },
    }),
  ]
}

async function noteFor(params: RemovalEntriesParams): Promise<Array<string>> {
  const { group, identity, subject } = params
  const isSupplied = (await suppliedFor(params)).some(
    ({ entry }) => entry.type === REMOVAL_ENTRY_TYPE,
  )
  if (isSupplied) return []
  return [
    await signLedgerEntry({
      identity,
      entry: { type: REMOVAL_ENTRY_TYPE, groupID: group.groupID, subject, value: 'removed' },
    }),
  ]
}

async function entriesFor(params: RemovalEntriesParams): Promise<Array<string>> {
  const { group, identity, input, subject } = params
  const isManaged = group.anchor.creatorManaged === true
  if (isManaged && isGroupCreator(group.anchor, subject))
    throw DeviceErrors.create('COMMIT_DENIED', { message: 'The creator cannot be removed' })
  if (!isManaged || isGroupCreator(group.anchor, identity.id)) {
    if (input.permanent === true)
      throw DeviceErrors.create('GROUP_OPERATION_UNSUPPORTED', {
        message: 'Only a manager who is not the creator can remove a member permanently',
      })
    return await demotionFor(params)
  }
  if (group.roster.roles.get(subject) === 'admin')
    throw DeviceErrors.create('COMMIT_DENIED', { message: 'Only the creator may remove an admin' })
  if (input.permanent !== true)
    throw DeviceErrors.create('REMOVAL_PERMANENT', {
      message: 'A removal by a manager is final and needs permanent: true',
    })
  return await noteFor(params)
}

export async function buildMemberRemoval(
  params: BuildMemberRemovalParams,
): Promise<CommitLedgerEntriesResult> {
  const { group, identity, memberDID, input } = params
  const leafIndex = group.findMemberLeafIndex(memberDID)
  if (leafIndex == null)
    throw DeviceErrors.create('MEMBER_UNKNOWN', { message: 'Member not found' })
  const added = await entriesFor({ ...params, subject: normalizeDID(memberDID) })
  return await removeMember({
    group,
    identity,
    leafIndex,
    ledgerEntries: [...(input.ledgerEntries ?? []), ...added],
    hubHandover: input.hubHandover,
  })
}
