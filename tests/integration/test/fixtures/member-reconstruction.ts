import { decodeClientState, restoreGroup } from '@kumiai/mls'
import type { LedgerEntrySlot } from '@kumiai/mls-rpc'
import { expect } from 'vitest'

import { createMemoryStateStore, type Member } from '../app-lane-e2e.js'
import {
  createMemberPersistence,
  memberPersistenceBacking,
  readMemberSnapshot,
} from '../member-persistence.js'

/** Rebuild from committed sealed rows, without retaining database cache keys or transaction closures. */
export async function reconstructMemberState(previous: Member, entrySlot: LedgerEntrySlot) {
  const bytes = await memberPersistenceBacking(previous.memberPersistence).serialize()
  const snapshot = await readMemberSnapshot(bytes, previous.control.key)
  if (snapshot.journal.state === null) throw new Error('Missing serialized MLS state')
  const journal = JSON.parse(new TextDecoder().decode(snapshot.journal.state)) as {
    state: Array<number>
    ledger: Array<string>
  }
  const state = decodeClientState(new Uint8Array(journal.state))
  if (state === undefined) throw new Error('Invalid serialized MLS state')
  const group = await restoreGroup({
    state,
    credential: snapshot.credential,
    ledgerEntries: journal.ledger,
    options: { resolveLedgerEntries: entrySlot.resolve },
  })
  const base = createMemoryStateStore(previous.control.key, undefined, [
    ['state', snapshot.journal],
  ])
  const persistence = createMemberPersistence(base, group, snapshot.rows)
  return { group, stateStore: persistence.stateStore }
}

export function assertReconstructedMember(previous: Member, next: Member): void {
  expect(next.memberPersistence, 'sender reconstruction replaces persistence').not.toBe(
    previous.memberPersistence,
  )
  const before = memberPersistenceBacking(previous.memberPersistence)
  const after = memberPersistenceBacking(next.memberPersistence)
  for (const field of ['db', 'owners', 'persistence', 'atRest'] as const)
    expect(after[field], `reconstruction replaces ${field}`).not.toBe(before[field])
  for (const field of [
    'stateStore',
    'control',
    'anchorStore',
    'appOutbox',
    'appCursorStore',
    'crypto',
    'mls',
    'peer',
  ] as const)
    expect(next[field], `reconstruction replaces ${field}`).not.toBe(previous[field])
  expect(next.stateStore.database, 'reconstruction replaces host database').not.toBe(
    previous.stateStore.database,
  )
  for (const field of ['completion', 'pending', 'cursor'] as const)
    expect(next.memberPersistence[field], `reconstruction replaces ${field}`).not.toBe(
      previous.memberPersistence[field],
    )
}

export async function committedMemberJournal(member: Member) {
  return (
    await readMemberSnapshot(
      await memberPersistenceBacking(member.memberPersistence).serialize(),
      member.control.key,
    )
  ).journal
}
