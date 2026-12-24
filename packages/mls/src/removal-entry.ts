import { normalizeDID } from '@kokuin/token'

import type { VerifiedLedgerEntry } from './ledger.js'

export const REMOVAL_ENTRY_TYPE = 'kumiai.removal'

export type RemovalValue = 'removed'

export function isRemovalValue(value: unknown): value is RemovalValue {
  return value === 'removed'
}

export type EnactedRemoval = { subject: string; issuer: string }

export function enactedRemovalsIn(entries: Array<VerifiedLedgerEntry>): Array<EnactedRemoval> {
  return entries
    .filter(({ entry }) => entry.type === REMOVAL_ENTRY_TYPE)
    .map(({ entry, issuer }) => ({
      subject: normalizeDID(entry.subject),
      issuer: normalizeDID(issuer),
    }))
}
