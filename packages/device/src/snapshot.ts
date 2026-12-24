import { normalizeDID } from '@kokuin/token'
import type { GroupHandle, GroupMember, GroupPermission, VerifiedLedgerEntry } from '@kumiai/mls'
import { readGroupAnchor } from '@kumiai/mls'
import type { ControlSnapshot } from '@kumiai/mls-rpc'

export type GroupSnapshot = ControlSnapshot & {
  groupID: string
  epoch: number
  members: Array<GroupMember>
  ownDID: string | null
  removedDIDs: Set<string>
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
  const members = handle.listMembers()
  return structuredClone({
    groupID: handle.groupID,
    epoch: Number(handle.epoch),
    ownDID: members.find((member) => member.leafIndex === handle.ownLeafIndex)?.id ?? null,
    members,
    anchor: readGroupAnchor(handle),
    capabilityTokens: new Map(handle.capabilityTokens),
    roster: { roles: new Map(handle.roster.roles) },
    hub: handle.hub,
    ledger: [...handle.ledger],
    bindings: new Map(
      members.flatMap((member) => {
        const did = normalizeDID(member.id)
        const binding = handle.bindingOfDID(did)
        return binding == null ? [] : [[did, binding] as const]
      }),
    ),
    removedDIDs: new Set(handle.removedDIDs),
    revokedDIDs: new Set(handle.revokedDevices().map(({ device }) => normalizeDID(device))),
    terminalRevokedDIDs: new Set(
      [...handle.registry.devices]
        .filter(
          ([, record]) =>
            record.status === 'revoked' &&
            (record.reason !== 'reset' || record.cascadedFrom != null),
        )
        .map(([did]) => normalizeDID(did)),
    ),
    memberLongForms: new Map(members.map((member) => [normalizeDID(member.id), member.longForm])),
  })
}

export type CompareSnapshotsParams = { before: GroupSnapshot; after: GroupSnapshot }

export function compareSnapshots({ before, after }: CompareSnapshotsParams): SnapshotChange | null {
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
    selfRemoved:
      before.ownDID != null &&
      before.members.some(
        (member) =>
          normalizeDID(member.id) === normalizeDID(before.ownDID ?? '') &&
          !newMembers.has(key(member)),
      ),
  })
}
