import type { LedgerEntry } from './ledger.js'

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
