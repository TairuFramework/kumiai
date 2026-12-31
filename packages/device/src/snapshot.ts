import type { CryptoProvider } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import type { GroupHandle, GroupMember, GroupPermission, VerifiedLedgerEntry } from '@kumiai/mls'
import { leavingOf, managerEntries } from '@kumiai/mls'
import { type RecoverySnapshot, recoverySnapshotOf } from '@kumiai/mls-rpc'

export type GroupSnapshot = RecoverySnapshot & {
  leaving: Array<string>
  ownDID: string | null
  removedDIDs: Set<string>
}

export type SnapshotManagerEntriesParams = {
  snapshot: GroupSnapshot
  crypto?: CryptoProvider
}

export async function snapshotManagerEntries({
  snapshot,
  crypto,
}: SnapshotManagerEntriesParams): Promise<ReadonlySet<string>> {
  const { anchor, groupID, ledger, capabilityTokens } = snapshot
  if (anchor == null) return new Set()
  return managerEntries({
    anchor,
    groupID,
    ledger,
    tokenLookup: () => ({ held: capabilityTokens, carried: new Map() }),
    crypto,
  })
}

export type SnapshotChange = {
  added: Array<GroupMember>
  removed: Array<GroupMember>
  roleChanged: Array<{
    member: GroupMember
    before: GroupPermission | undefined
    after: GroupPermission | undefined
  }>
  ledgerEntries: Array<VerifiedLedgerEntry>
  selfRemoved: boolean
}

export function snapshotOf(handle: GroupHandle): GroupSnapshot {
  const snapshot = recoverySnapshotOf(handle)
  return {
    ...snapshot,
    leaving: leavingOf({ registry: snapshot.registry, members: snapshot.members }),
    ownDID: snapshot.members.find((member) => member.leafIndex === handle.ownLeafIndex)?.id ?? null,
    removedDIDs: new Set(handle.removedDIDs),
  }
}

export type CompareSnapshotsParams = { before: GroupSnapshot; after: GroupSnapshot }

export function compareSnapshots({ before, after }: CompareSnapshotsParams): SnapshotChange | null {
  const { ownDID } = before
  const key = (member: GroupMember) => JSON.stringify([normalizeDID(member.id), member.leafIndex])
  const oldMembers = new Set(before.members.map(key))
  const newMembers = new Set(after.members.map(key))
  const added = after.members.filter((member) => !oldMembers.has(key(member)))
  const removed = before.members.filter((member) => !newMembers.has(key(member)))
  const roleChanged = after.members.flatMap((member) => {
    const did = normalizeDID(member.id)
    const prior = before.roster.roles.get(did)
    const next = after.roster.roles.get(did)
    return !before.members.some((previous) => normalizeDID(previous.id) === did) || prior === next
      ? []
      : [{ member, before: prior, after: next }]
  })
  const oldEntries = new Set(before.ledger.map((entry) => entry.entryID))
  const ledgerChanged =
    before.ledger.length !== after.ledger.length ||
    after.ledger.some((entry) => !oldEntries.has(entry.entryID))
  const rolesChanged =
    before.roster.roles.size !== after.roster.roles.size ||
    [...after.roster.roles].some(([did, role]) => before.roster.roles.get(did) !== role)
  if (
    before.epoch === after.epoch &&
    !ledgerChanged &&
    !rolesChanged &&
    before.leaving.length === after.leaving.length &&
    before.leaving.every((did, index) => did === after.leaving[index]) &&
    added.length === 0 &&
    removed.length === 0
  )
    return null

  return structuredClone({
    added,
    removed,
    roleChanged,
    ledgerEntries: after.ledger
      .filter(
        (entry) =>
          !oldEntries.has(entry.entryID) && !entry.verified.entry.type.startsWith('kumiai.'),
      )
      .map((entry) => entry.verified),
    selfRemoved: ownDID != null && normalizeDID(after.ownDID ?? '') !== normalizeDID(ownDID),
  })
}
