import { normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { type FoldDrop, type FoldInput, foldLedger, type LedgerReducer } from './fold.js'
import type { LedgerLogEntry } from './group-handle.js'
import type { VerifiedLedgerEntry } from './ledger.js'

export type GroupPermission = 'admin' | 'member'

export const ROLE_ENTRY_TYPE = 'kumiai.role'

export type RoleValue = GroupPermission

export type RosterState = { roles: ReadonlyMap<string, GroupPermission> }

export function adminCount(state: RosterState): number {
  let count = 0
  for (const permission of state.roles.values()) {
    if (permission === 'admin') {
      count += 1
    }
  }
  return count
}

export const roleReducer: LedgerReducer<RoleValue, RosterState> = {
  type: ROLE_ENTRY_TYPE,
  seed: (anchor) => ({
    roles: new Map([[normalizeDID(anchor.controller ?? anchor.creatorDID), 'admin']]),
  }),
  verifyAuthority: ({ verified, stateSoFar }) =>
    stateSoFar.roles.get(normalizeDID(verified.issuer)) === 'admin',
  apply: ({ verified, stateSoFar }) => {
    const roles = new Map(stateSoFar.roles)
    roles.set(normalizeDID(verified.entry.subject), verified.entry.value)
    return { roles }
  },
}

export type FoldRosterParams = {
  entries: Array<FoldInput<RoleValue>>
  anchor: GroupAnchor
  groupID: string
  onDrop?: (drop: FoldDrop) => void
}

export function foldRoster({ entries, anchor, groupID, onDrop }: FoldRosterParams): RosterState {
  const scoped: LedgerReducer<RoleValue, RosterState> = {
    type: roleReducer.type,
    seed: roleReducer.seed,
    verifyAuthority: ({ verified, stateSoFar }) => {
      if (verified.entry.groupID !== groupID) {
        return false
      }
      if (!roleReducer.verifyAuthority({ verified, stateSoFar })) {
        return false
      }
      return adminCount(roleReducer.apply({ verified, stateSoFar })) > 0
    },
    apply: roleReducer.apply,
  }
  return foldLedger({ entries, anchor, reducer: scoped, onDrop })
}

export type PositionedFoldInput<TValue> = FoldInput<TValue> & {
  position: number
}

export type AdminRosterState = { admins: Set<string> }

export type FoldAdminRosterParams = {
  entries: Array<PositionedFoldInput<RoleValue>>
  anchor: GroupAnchor
  groupID: string
  throughPosition?: number
}

export function foldAdminRoster({
  entries,
  anchor,
  groupID,
  throughPosition,
}: FoldAdminRosterParams): AdminRosterState {
  const scoped =
    throughPosition == null
      ? entries
      : entries.filter(({ position }) => position <= throughPosition)
  const roster = foldRoster({ entries: scoped, anchor, groupID })
  const admins = new Set<string>()
  for (const [did, permission] of roster.roles) {
    if (permission === 'admin') {
      admins.add(did)
    }
  }
  return { admins }
}

export function selectRoleEntries(
  ledger: ReadonlyArray<LedgerLogEntry>,
): Array<PositionedFoldInput<RoleValue>> {
  const entries: Array<PositionedFoldInput<RoleValue>> = []
  for (const [position, held] of ledger.entries()) {
    if (held.verified.entry.type !== ROLE_ENTRY_TYPE) {
      continue
    }
    entries.push({
      verified: held.verified as VerifiedLedgerEntry<RoleValue>,
      entryID: held.entryID,
      position,
    })
  }
  return entries
}
