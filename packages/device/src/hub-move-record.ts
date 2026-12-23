import type { HubValue } from '@kumiai/mls'
import { canonicalStringify } from '@sozai/json'

import type { StateChangeCause } from './group-registry.js'
import type { GroupRecord, HubChange } from './records.js'

export type HubMoveCause = StateChangeCause | 'create' | 'join' | 'rejoin'
export type NextHubChangeParams = {
  record: GroupRecord
  entry: HubValue | null
  previous: HubValue | null
  cause: HubMoveCause
  canonical(url: string): string | null
}

export function nextHubChange({
  record,
  entry,
  previous,
  cause,
  canonical,
}: NextHubChangeParams): HubChange | null {
  if (record.designatedHubURL == null || record.anchored || entry == null) return record.hubChange
  if (
    previous != null &&
    entry.hubURL === previous.hubURL &&
    entry.hubStoreID === previous.hubStoreID &&
    entry.serverDID === previous.serverDID
  )
    return record.hubChange
  const hubURL = canonical(entry.hubURL) ?? entry.hubURL
  if (hubURL === record.designatedHubURL && entry.hubStoreID === record.source?.hubStoreID)
    return null
  return {
    hubURL,
    hubStoreID: entry.hubStoreID,
    serverDID: entry.serverDID,
    readOwed:
      cause === 'recovery' || cause === 'ledgerBootstrap' || record.hubChange?.readOwed === true,
  }
}

export function sameHubChange(left: HubChange | null, right: HubChange | null): boolean {
  return canonicalStringify(left) === canonicalStringify(right)
}

export function closesLog(record: GroupRecord): boolean {
  return (
    record.status === 'active' &&
    !record.anchored &&
    record.hubChange != null &&
    record.hubChange.hubStoreID !== record.source?.hubStoreID
  )
}
