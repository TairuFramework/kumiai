import { normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { checkCreatorRule } from './creator-rule.js'
import type { FoldDrop, FoldInput, LedgerReducer } from './fold.js'
import type { LedgerLogEntry } from './group-handle.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { REMOVAL_ENTRY_TYPE, type RemovalValue } from './removal-entry.js'

export type GroupPermission = 'admin' | 'member'

export const ROLE_ENTRY_TYPE = 'kumiai.role'

export type RoleValue = GroupPermission

export type RosterValue = RoleValue | RemovalValue

export function isRoleValue(value: unknown): value is RoleValue {
  return value === 'admin' || value === 'member'
}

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
  entries: Array<FoldInput<RosterValue>>
  anchor: GroupAnchor
  groupID: string
  onDrop?: (drop: FoldDrop) => void
}

export function foldRoster({ entries, anchor, groupID, onDrop }: FoldRosterParams): RosterState {
  let roster = roleReducer.seed(anchor)
  const removed = new Set<string>()
  for (const { verified, entryID } of entries) {
    const { entry, issuer } = verified
    const drop = (reason: string) => onDrop?.({ entryID, type: entry.type, reason })
    if (entry.type !== ROLE_ENTRY_TYPE && entry.type !== REMOVAL_ENTRY_TYPE) {
      drop(`unrelated type '${entry.type}' for the roster`)
      continue
    }
    if (entry.groupID !== groupID) {
      drop(`cross-group entry for '${groupID}'`)
      continue
    }
    const rule = checkCreatorRule({ anchor, roster, removed, issuer, entry })
    if (!rule.ok) {
      drop(rule.reason)
      continue
    }
    if (entry.type === REMOVAL_ENTRY_TYPE) {
      removed.add(normalizeDID(entry.subject))
      continue
    }
    const role = verified as VerifiedLedgerEntry<RoleValue>
    if (!roleReducer.verifyAuthority({ verified: role, stateSoFar: roster })) {
      drop(`issuer '${issuer}' not authorized`)
      continue
    }
    const next = roleReducer.apply({ verified: role, stateSoFar: roster })
    if (adminCount(next) === 0) {
      drop('would empty the admin set')
      continue
    }
    roster = next
  }
  return roster
}

export type PositionedFoldInput<TValue> = FoldInput<TValue> & {
  position: number
}

export type AdminRosterState = { admins: Set<string> }

export type FoldAdminRosterParams = {
  entries: Array<PositionedFoldInput<RosterValue>>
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
): Array<PositionedFoldInput<RosterValue>> {
  const entries: Array<PositionedFoldInput<RosterValue>> = []
  for (const [position, held] of ledger.entries()) {
    const { type } = held.verified.entry
    if (type !== ROLE_ENTRY_TYPE && type !== REMOVAL_ENTRY_TYPE) {
      continue
    }
    entries.push({
      verified: held.verified as VerifiedLedgerEntry<RosterValue>,
      entryID: held.entryID,
      position,
    })
  }
  return entries
}
