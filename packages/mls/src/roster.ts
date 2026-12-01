import { normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { type FoldDrop, type FoldInput, foldLedger, type LedgerReducer } from './fold.js'
import type { LedgerLogEntry } from './group-handle.js'
import type { VerifiedLedgerEntry } from './ledger.js'

/** The permission a DID holds in the group: full control, or membership only. */
export type GroupPermission = 'admin' | 'member'

/** The ledger entry `type` the roster projects. */
export const ROLE_ENTRY_TYPE = 'kumiai.role'

/** A role claim's value: the permission the subject is granted. */
export type RoleValue = GroupPermission

/**
 * Folded roster: every DID that has been granted a permission, keyed by
 * normalized DID. The map is DID-keyed rather than leaf-keyed, so it can hold a
 * role for a DID that has no MLS membership yet.
 */
export type RosterState = { roles: ReadonlyMap<string, GroupPermission> }

/** Count the admins in a roster state. */
export function adminCount(state: RosterState): number {
  let count = 0
  for (const permission of state.roles.values()) {
    if (permission === 'admin') {
      count += 1
    }
  }
  return count
}

/**
 * Self-referential role reducer. Authority is rooted at the genesis anchor (the
 * controller or creator is the epoch-0 admin) and grows only through admins-so-far: every
 * grant or demotion must be issued by a DID already an admin in the state
 * accumulated from strictly-earlier entries. That state-so-far check is what
 * makes rotation sound — an admin can demote the very admin that promoted them
 * without retroactively voiding their own earlier grants.
 *
 * This reducer knows neither the group it belongs to nor the empty-admin guard.
 * {@link foldRoster} is the safe entry point that adds both; this piece is the
 * composable seed / authority / apply the fold turns on.
 */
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

/**
 * Fold a group's `kumiai.role` ledger into the current roster.
 *
 * The reducer cannot filter by `groupID` on its own — the anchor carries no
 * group id — so the group is passed explicitly and closed over here: an entry
 * signed for another group is dropped even though its signature verifies, since
 * the signed `groupID` is the only defence against a replayed grant. The
 * empty-admin guard is layered in the same place: an entry that would leave the
 * roster with zero admins is dropped, so the group can never be bricked into a
 * state where nobody can add, remove, promote, or demote. Both drops are routed
 * through `verifyAuthority` so they reach the optional `onDrop` observer that
 * {@link foldLedger} calls; only there does the fold surface a skip.
 */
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
      // Fold-step guard: reject a claim whose would-be next state has no admin.
      return adminCount(roleReducer.apply({ verified, stateSoFar })) > 0
    },
    apply: roleReducer.apply,
  }
  return foldLedger({ entries, anchor, reducer: scoped, onDrop })
}

/**
 * A fold input paired with its slot in the group's control ledger. The slot, not the
 * entry, orders: a repeated token (a demotion back to a held role) shares its
 * `entryID` with the earlier one.
 */
export type PositionedFoldInput<TValue> = FoldInput<TValue> & {
  /** Index in the handle's ledger, in enactment order. */
  position: number
}

/** Folded admin set: the normalized DIDs holding the admin role. */
export type AdminRosterState = { admins: Set<string> }

export type FoldAdminRosterParams = {
  entries: Array<PositionedFoldInput<RoleValue>>
  anchor: GroupAnchor
  groupID: string
  /** Fold only entries at or before this ledger position. */
  throughPosition?: number
}

/**
 * Fold role entries into the admin set, optionally as it stood at `throughPosition`.
 * A position is assigned by the commit chain, not asserted by the signer, so it
 * cannot be backdated.
 */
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

/**
 * Select the role entries of a handle's ledger as positioned fold inputs. The
 * position indexes the WHOLE ledger, so a role entry's slot compares with any
 * other entry's.
 */
export function selectRoleEntries(
  ledger: ReadonlyArray<LedgerLogEntry>,
): Array<PositionedFoldInput<RoleValue>> {
  const entries: Array<PositionedFoldInput<RoleValue>> = []
  for (const [position, held] of ledger.entries()) {
    if (held.verified.entry.type !== ROLE_ENTRY_TYPE) {
      continue
    }
    entries.push({
      // The log is typed over an unknown value; the entry type says it is a role.
      verified: held.verified as VerifiedLedgerEntry<RoleValue>,
      entryID: held.entryID,
      position,
    })
  }
  return entries
}
