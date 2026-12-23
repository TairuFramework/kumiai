import { type CryptoOptions, normalizeDID, type YieldOptions } from '@kokuin/token'

import { type GroupAnchor, LEDGER_HEAD_EXTENSION_TYPE } from './anchor.js'
import { RemovedMemberError } from './errors.js'
import type { FoldInput } from './fold.js'
import { assertHeadMatches, computeHead, decodeLedgerHead } from './head.js'
import { ledgerEntryDigest, verifyLedgerEntry } from './ledger.js'
import { foldControl } from './registry.js'
import type { RosterState } from './roster.js'
import type { GroupExtension } from './types.js'

export type AssertCreatorManagedMembersParams = {
  anchor: GroupAnchor
  groupID: string
  ownDID: string
  members: Iterable<{ id: string }>
  roster: RosterState
  removed: ReadonlySet<string>
  ledgerComplete: boolean
}

export function assertCreatorManagedMembers({
  anchor,
  groupID,
  ownDID,
  members,
  roster,
  removed,
  ledgerComplete,
}: AssertCreatorManagedMembersParams): void {
  if (anchor.creatorManaged !== true) return
  const memberDID = normalizeDID(ownDID)
  if (removed.has(memberDID)) throw new RemovedMemberError({ groupID, memberDID })
  const held = new Set([...members].map(({ id }) => normalizeDID(id)))
  const creator = normalizeDID(anchor.creatorDID)
  if (!held.has(creator) || roster.roles.get(creator) !== 'admin')
    throw new Error('the creator is not an admin member of the group')
  if ([...held].some((did) => removed.has(did)))
    throw new Error('the group still holds a removed device')
  if (ledgerComplete && !roster.roles.has(memberDID))
    throw new Error('the creator gave this device no role in the group')
}

export type AssertNotRemovedParams = CryptoOptions &
  YieldOptions & {
    anchor: GroupAnchor
    groupID: string
    ownDID: string
    extensions: Array<GroupExtension>
    ledgerEntries: Array<string>
  }

export async function assertNotRemoved({
  anchor,
  groupID,
  ownDID,
  extensions,
  ledgerEntries,
  ...options
}: AssertNotRemovedParams): Promise<void> {
  if (anchor.creatorManaged !== true) return
  const extension = extensions.find(({ type }) => type === LEDGER_HEAD_EXTENSION_TYPE)
  const head = extension == null ? null : decodeLedgerHead(extension.data)
  if (head == null) throw new Error('the group has no ledger head extension')
  assertHeadMatches({
    expected: head.head,
    actual: computeHead({ groupID, entryIDs: ledgerEntries.map(ledgerEntryDigest) }),
  })
  const entries: Array<FoldInput> = []
  for (const token of ledgerEntries) {
    const verified = await verifyLedgerEntry({ token, ...options })
    if (verified != null) entries.push({ verified, entryID: ledgerEntryDigest(token) })
  }
  const { removed } = await foldControl({
    entries,
    anchor,
    groupID,
    tokens: { held: new Map(), carried: new Map() },
    ...options,
  })
  const memberDID = normalizeDID(ownDID)
  if (removed.has(memberDID)) throw new RemovedMemberError({ groupID, memberDID })
}
