import type { CryptoProvider } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import {
  type GroupHandle,
  ledgerEntryDigest,
  ROLE_ENTRY_TYPE,
  verifyLedgerEntry,
} from '@kumiai/mls'
import { HLC } from '@sozai/hlc'

export type KnownRoles = Record<string, Array<string>>
type RoleLedger = Pick<GroupHandle, 'ledger'>['ledger']
export type KnownRolesParams = { ledger: RoleLedger; tokens: Array<string> }
export type ReplacedRolesParams = KnownRolesParams & { known: KnownRoles; crypto?: CryptoProvider }

export function withoutHeld({ ledger, tokens }: KnownRolesParams): Array<string> {
  const held = new Set(ledger.map(({ entryID }) => entryID))
  return tokens.filter((token) => !held.has(ledgerEntryDigest(token)))
}

export function knownRolesOf({ ledger, tokens }: KnownRolesParams): KnownRoles {
  const wanted = new Set(tokens.map(ledgerEntryDigest))
  const earlier = new Map<string, Array<string>>()
  const known: KnownRoles = {}
  for (const { entryID, verified } of ledger) {
    if (verified.entry.type !== ROLE_ENTRY_TYPE) continue
    const subject = normalizeDID(verified.entry.subject)
    const seen = earlier.get(subject) ?? []
    if (wanted.has(entryID)) known[entryID] = seen
    earlier.set(subject, [...seen, entryID])
  }
  return known
}

export async function withoutReplacedRoles({
  ledger,
  tokens,
  known,
  crypto,
}: ReplacedRolesParams): Promise<Array<string>> {
  const held = new Set(ledger.map(({ entryID }) => entryID))
  const isCurrent = async (token: string): Promise<boolean> => {
    const entryID = ledgerEntryDigest(token)
    if (held.has(entryID)) return true
    const lost = (await verifyLedgerEntry({ token, crypto }))?.entry
    if (lost?.type !== ROLE_ENTRY_TYPE) return true
    const seen = new Set([entryID, ...(known[entryID] ?? [])])
    const stamp = HLC.tryParse(lost.ord ?? '')
    return ledger.every(({ entryID, verified: { entry } }) => {
      if (entry.type !== ROLE_ENTRY_TYPE || seen.has(entryID)) return true
      if (normalizeDID(entry.subject) !== normalizeDID(lost.subject)) return true
      const newer = HLC.tryParse(entry.ord ?? '')
      return stamp != null && newer != null && HLC.compare(stamp, newer) > 0
    })
  }
  const current = await Promise.all(tokens.map(isCurrent))
  return tokens.filter((_, index) => current[index])
}
