import {
  type ConformanceOwedEntriesIntent,
  type ConformanceRecoveryJournal,
  type ConformanceRecoveryRecord,
  testRecoveryJournalConformance,
} from '@kumiai/rpc-conformance'
import {
  createMemoryRecoveryJournal,
  type MemoryRecoveryJournal,
  type RecoveryJournalMethod,
} from '@kumiai/rpc-testing'
import { expect, expectTypeOf, test } from 'vitest'

import type { RecoveryJournal, RecoveryRecord } from '../src/recovery-journal.js'
import { decodeOwedIntent, encodeOwedIntent } from '../src/recovery-record.js'
import { readOwedIntent } from './fixtures/recovery-record.js'

const _journalIsAPort = (journal: RecoveryJournal): ConformanceRecoveryJournal => journal
const _portIsAJournal = (journal: ConformanceRecoveryJournal): RecoveryJournal => journal
const _recordIsAPort = (record: RecoveryRecord): ConformanceRecoveryRecord => record
const _portIsARecord = (record: ConformanceRecoveryRecord): RecoveryRecord => record
const _intentIsAPort = (intent: Uint8Array): ConformanceOwedEntriesIntent => intent
const _portIsAnIntent = (intent: ConformanceOwedEntriesIntent): Uint8Array => intent

expectTypeOf<RecoveryJournal>().toEqualTypeOf<ConformanceRecoveryJournal>()
expectTypeOf<RecoveryRecord>().toEqualTypeOf<ConformanceRecoveryRecord>()
expectTypeOf<Uint8Array>().toEqualTypeOf<ConformanceOwedEntriesIntent>()

const entry: RecoveryRecord = {
  publishID: 'recovery-a',
  identity: new Uint8Array(32).fill(1),
  content: new Uint8Array([255, 0]),
  position: null,
  fingerprint: null,
  abandoned: false,
}

const port: RecoveryJournal = createMemoryRecoveryJournal()

testRecoveryJournalConformance({
  label: 'memory recovery journal',
  createJournal: createMemoryRecoveryJournal,
})

test('the memory journal implements the recovery journal port', async () => {
  expect(await port.get()).toBeNull()
})

test('a crashed journal refuses every later write until revived', async () => {
  const journal = createMemoryRecoveryJournal()
  journal.crashAt({ method: 'put', applied: true })
  await expect(journal.put(entry)).rejects.toThrow('Recovery journal crashed')
  expect(journal.record()).toEqual(entry)
  expect(journal.crashed()).toBe(true)
  const writes = [
    () => journal.put({ ...entry, publishID: 'recovery-b' }),
    () =>
      journal.markPublished({
        publishID: entry.publishID,
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
      }),
    () => journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' }),
    () => journal.clear(entry.publishID),
    () =>
      journal.putIntent(encodeOwedIntent({ owed: ['role:bob=admin'], awaitingBootstrap: null })),
    () => journal.clearIntent(),
    () => journal.forgetAbandonedBefore({ position: 'position-b' }),
  ]
  for (const write of writes) {
    await expect(write()).rejects.toThrow('Recovery journal crashed')
    expect(journal.record()).toEqual(entry)
    expect(journal.intent()).toBeNull()
  }
  expect(await journal.get()).toEqual(entry)
  expect(await journal.getIntent()).toBeNull()
  expect(journal.trace()).toEqual(['put:recovery-a'])
  journal.revive()
  expect(journal.crashed()).toBe(false)
  await journal.clear(entry.publishID)
  expect(journal.record()).toBeNull()
})

test('a failed write leaves the journal unchanged', async () => {
  const journal = createMemoryRecoveryJournal()
  journal.failNext('put')
  await expect(journal.put(entry)).rejects.toThrow('Recovery journal write refused')
  expect(journal.record()).toBeNull()
  expect(journal.trace()).toEqual([])
  await journal.put(entry)
  expect(journal.record()).toEqual(entry)
})

test('a crash before an operation leaves it unapplied and counts only matching calls', async () => {
  const journal = createMemoryRecoveryJournal({ record: entry })
  journal.crashAt({ method: 'markPublished', applied: false, occurrence: 2 })
  await journal.get()
  await journal.markPublished({
    publishID: 'other',
    position: 'other',
    fingerprint: new Uint8Array(32).fill(2),
  })
  expect(journal.crashed()).toBe(false)
  await expect(
    journal.markPublished({
      publishID: entry.publishID,
      position: 'position-a',
      fingerprint: new Uint8Array(32).fill(2),
    }),
  ).rejects.toThrow('Recovery journal crashed')
  expect(journal.record()).toEqual(entry)
  expect(journal.trace()).toEqual([])
  journal.revive()
  await journal.markPublished({
    publishID: entry.publishID,
    position: 'position-a',
    fingerprint: new Uint8Array(32).fill(2),
  })
  expect(journal.record()).toEqual({
    ...entry,
    position: 'position-a',
    fingerprint: new Uint8Array(32).fill(2),
  })
})

test('fault injection applies to every journal method', async () => {
  const owed = encodeOwedIntent({ owed: ['role:bob=admin'], awaitingBootstrap: null })
  const operations = [
    { method: 'get', run: (journal: MemoryRecoveryJournal) => journal.get() },
    { method: 'put', run: (journal: MemoryRecoveryJournal) => journal.put(entry) },
    {
      method: 'markPublished',
      run: (journal: MemoryRecoveryJournal) =>
        journal.markPublished({
          publishID: entry.publishID,
          position: 'position-a',
          fingerprint: new Uint8Array(32).fill(2),
        }),
    },
    {
      method: 'markAbandoned',
      run: (journal: MemoryRecoveryJournal) =>
        journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' }),
    },
    { method: 'clear', run: (journal: MemoryRecoveryJournal) => journal.clear(entry.publishID) },
    { method: 'abandoned', run: (journal: MemoryRecoveryJournal) => journal.abandoned() },
    {
      method: 'forgetAbandonedBefore',
      run: (journal: MemoryRecoveryJournal) =>
        journal.forgetAbandonedBefore({ position: 'position-b' }),
    },
    { method: 'getIntent', run: (journal: MemoryRecoveryJournal) => journal.getIntent() },
    {
      method: 'putIntent',
      run: (journal: MemoryRecoveryJournal) =>
        journal.putIntent(
          encodeOwedIntent({ owed: ['role:carol=admin'], awaitingBootstrap: null }),
        ),
    },
    { method: 'clearIntent', run: (journal: MemoryRecoveryJournal) => journal.clearIntent() },
  ] satisfies Array<{
    method: RecoveryJournalMethod
    run: (journal: MemoryRecoveryJournal) => Promise<unknown>
  }>
  for (const { method, run } of operations) {
    const journal = createMemoryRecoveryJournal({ record: entry, intent: owed })
    journal.failNext(method)
    await expect(run(journal)).rejects.toThrow('Recovery journal write refused')
    expect(journal.record()).toEqual(entry)
    expect(journal.intent()).toEqual(owed)
    expect(journal.trace()).toEqual([])
    expect(journal.crashed()).toBe(false)
    await run(journal)

    for (const applied of [false, true]) {
      const crashing = createMemoryRecoveryJournal({ record: entry, intent: owed })
      const reference = createMemoryRecoveryJournal({ record: entry, intent: owed })
      if (applied) await run(reference)
      crashing.crashAt({ method, applied })
      await expect(run(crashing)).rejects.toThrow('Recovery journal crashed')
      expect(crashing.crashed()).toBe(true)
      expect(crashing.record()).toEqual(reference.record())
      expect(crashing.intent()).toEqual(reference.intent())
      expect(await crashing.abandoned()).toEqual(await reference.abandoned())
      expect(crashing.trace()).toEqual(reference.trace())
    }
  }
})

test('record and intent snapshots never alias seeded or returned data', async () => {
  const initial = { ...entry, identity: entry.identity.slice(), content: entry.content.slice() }
  const originalIntent = {
    inFlight: ['role:zoe=admin'],
    owed: ['role:bob=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'consumer' as const,
      entries: ['role:alice=admin'],
    },
  }
  const intent = encodeOwedIntent(originalIntent)
  const journal = createMemoryRecoveryJournal({ record: initial, intent })
  initial.identity[0] = 9
  initial.content[0] = 9
  intent[0] = 9
  expect(journal.record()).toEqual(entry)
  const read = journal.record()
  if (read == null) throw new Error('Missing record')
  read.identity[0] = 8
  read.content[0] = 8
  expect(journal.record()).toEqual(entry)
  const snapshotBytes = journal.intent()
  const snapshot = snapshotBytes == null ? null : decodeOwedIntent(snapshotBytes)
  if (snapshot?.awaitingBootstrap == null) throw new Error('Missing intent')
  snapshot.inFlight?.push('role:carol=admin')
  snapshot.owed.push('role:carol=admin')
  snapshot.awaitingBootstrap.entries.push('role:carol=admin')
  expect(readOwedIntent(await journal.getIntent())).toEqual({
    inFlight: ['role:zoe=admin'],
    owed: ['role:bob=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'consumer',
      entries: ['role:alice=admin'],
    },
  })
  await journal.putIntent(
    encodeOwedIntent({
      ...originalIntent,
      inFlight: [...originalIntent.inFlight, 'role:carol=admin'],
      owed: [...originalIntent.owed, 'role:carol=admin'],
      awaitingBootstrap: {
        ...originalIntent.awaitingBootstrap,
        entries: [...originalIntent.awaitingBootstrap.entries, 'role:carol=admin'],
      },
    }),
  )
  originalIntent.owed.push('role:zoe=admin')
  const returnedBytes = await journal.getIntent()
  const returned = returnedBytes == null ? null : decodeOwedIntent(returnedBytes)
  if (returned?.awaitingBootstrap == null) throw new Error('Missing intent')
  returned.owed.push('role:zoe=admin')
  returned.awaitingBootstrap.entries.push('role:zoe=admin')
  expect(readOwedIntent(journal.intent())).toEqual({
    inFlight: ['role:zoe=admin', 'role:carol=admin'],
    owed: ['role:bob=admin', 'role:carol=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'consumer',
      entries: ['role:alice=admin', 'role:carol=admin'],
    },
  })
})

test('the trace records applied writes and returns an isolated snapshot', async () => {
  const journal = createMemoryRecoveryJournal()
  await journal.put(entry)
  await journal.put(entry)
  await journal.markPublished({
    publishID: entry.publishID,
    position: 'position-a',
    fingerprint: new Uint8Array(32).fill(2),
  })
  await journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' })
  await journal.putIntent(encodeOwedIntent({ owed: [], awaitingBootstrap: null }))
  await journal.clear('other')
  await journal.clear(entry.publishID)
  await journal.clearIntent()
  journal.trace().push('outside')
  expect(journal.trace()).toEqual([
    'put:recovery-a',
    'markPublished:recovery-a',
    'markAbandoned:recovery-a',
    'putIntent',
    'clear:recovery-a',
    'clearIntent',
  ])
})
