import { normalizeDID } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { HUB_ENTRY_TYPE } from './hub-entry.js'
import type { LedgerEntry } from './ledger.js'
import { DEVICE_ENTRY_TYPE } from './registry.js'
import { isRemovalValue, REMOVAL_ENTRY_TYPE } from './removal-entry.js'
import { isRoleValue, ROLE_ENTRY_TYPE, type RosterState } from './roster.js'

export type CreatorRuleParams = {
  anchor: GroupAnchor
  roster: RosterState
  removed: ReadonlySet<string>
  issuer: string
  entry: LedgerEntry
}

export type CreatorRuleResult = { ok: true } | { ok: false; reason: string }

export function isGroupCreator(anchor: GroupAnchor, did: string): boolean {
  return normalizeDID(did) === normalizeDID(anchor.creatorDID)
}

function checkRole({ anchor, removed, issuer, entry }: CreatorRuleParams): CreatorRuleResult {
  if (!isGroupCreator(anchor, issuer)) {
    return { ok: false, reason: 'only the creator can change roles in this group' }
  }
  if (!isRoleValue(entry.value)) {
    return { ok: false, reason: 'invalid role value' }
  }
  if (removed.has(normalizeDID(entry.subject))) {
    return { ok: false, reason: `'${entry.subject}' has a removal note` }
  }
  if (isGroupCreator(anchor, entry.subject) && entry.value !== 'admin') {
    return { ok: false, reason: 'the creator stays an admin of this group' }
  }
  return { ok: true }
}

function checkRemoval({
  anchor,
  roster,
  removed,
  issuer,
  entry,
}: CreatorRuleParams): CreatorRuleResult {
  if (!isRemovalValue(entry.value)) {
    return { ok: false, reason: 'invalid removal value' }
  }
  if (isGroupCreator(anchor, issuer) || roster.roles.get(normalizeDID(issuer)) !== 'admin') {
    return { ok: false, reason: 'a removal note needs an admin other than the creator' }
  }
  const subject = normalizeDID(entry.subject)
  if (removed.has(subject)) {
    return { ok: false, reason: `'${entry.subject}' already has a removal note` }
  }
  if (roster.roles.get(subject) !== 'member') {
    return { ok: false, reason: 'a removal note needs an ordinary member as its subject' }
  }
  return { ok: true }
}

export function checkCreatorRule(params: CreatorRuleParams): CreatorRuleResult {
  const { anchor, issuer, entry } = params
  if (anchor.creatorManaged !== true) {
    return entry.type === REMOVAL_ENTRY_TYPE
      ? { ok: false, reason: 'a removal note needs a group managed by its creator' }
      : { ok: true }
  }
  switch (entry.type) {
    case ROLE_ENTRY_TYPE:
      return checkRole(params)
    case HUB_ENTRY_TYPE:
      return isGroupCreator(anchor, issuer)
        ? { ok: true }
        : { ok: false, reason: 'only the creator can change the hub of this group' }
    case DEVICE_ENTRY_TYPE:
      return { ok: false, reason: 'device entries are not allowed in this group' }
    case REMOVAL_ENTRY_TYPE:
      return checkRemoval(params)
    default:
      return { ok: true }
  }
}
