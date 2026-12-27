import type { CryptoOptions } from '@kokuin/token'

import type { GroupAnchor } from './anchor.js'
import { checkCreatorRule } from './creator-rule.js'
import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import type { LedgerEntry, VerifiedLedgerEntry } from './ledger.js'
import { isManagementDevice } from './manager-authority.js'
import { authority, type DeviceRegistry } from './registry.js'
import type { RosterState } from './roster.js'
import type { YieldOptions } from './types.js'

export const HUB_ENTRY_TYPE = 'kumiai.hub'

export type HubValue = {
  hubURL: string
  hubStoreID: string
  serverDID: string
}

const HUB_URL = /^https?:\/\/[A-Za-z0-9.:[\]_-]+(?:[/?][\x21\x22\x24-\x5b\x5d-\x7e]*)?$/

export function isHubValue(value: unknown): value is HubValue {
  if (value == null || typeof value !== 'object') return false
  const v = value as Record<string, unknown>
  return (
    Object.keys(v).length === 3 &&
    typeof v.hubURL === 'string' &&
    v.hubURL.length <= 2048 &&
    HUB_URL.test(v.hubURL) &&
    typeof v.hubStoreID === 'string' &&
    v.hubStoreID.length >= 1 &&
    v.hubStoreID.length <= 256 &&
    typeof v.serverDID === 'string' &&
    v.serverDID.startsWith('did:') &&
    v.serverDID.length <= 2048
  )
}

export type HubEntryResult = { ok: true; hub: HubValue } | { ok: false; reason: string }

export function readHubEntry(entry: LedgerEntry): HubEntryResult {
  if (!isHubValue(entry.value)) return { ok: false, reason: 'invalid hub value' }
  if (entry.subject !== entry.groupID) {
    return { ok: false, reason: 'hub entry subject is not the group' }
  }
  return { ok: true, hub: { ...entry.value } }
}

export type CheckHubEntryParams = CryptoOptions &
  YieldOptions &
  ControllerHeadResolutionOptions & {
    anchor: GroupAnchor
    roster: RosterState
    registry: DeviceRegistry
    removed: ReadonlySet<string>
    verified: VerifiedLedgerEntry
  }

export async function checkHubEntry({
  anchor,
  roster,
  registry,
  removed,
  verified,
  ...options
}: CheckHubEntryParams): Promise<HubEntryResult> {
  const read = readHubEntry(verified.entry)
  if (!read.ok) return read
  if (anchor.controller != null) {
    if (anchor.hubGenesis != null)
      return { ok: false, reason: 'anchored controller hub cannot change' }
    return (await isManagementDevice({
      registry,
      controller: anchor.controller,
      did: verified.issuer,
      ...options,
    }))
      ? read
      : { ok: false, reason: 'hub issuer is not a management device' }
  }
  const issuer = authority({ registry, issuer: verified.issuer })
  const rule = checkCreatorRule({ anchor, roster, removed, issuer, entry: verified.entry })
  if (!rule.ok) return rule
  return roster.roles.get(issuer) === 'admin'
    ? read
    : { ok: false, reason: `non-admin issuer '${verified.issuer}'` }
}
