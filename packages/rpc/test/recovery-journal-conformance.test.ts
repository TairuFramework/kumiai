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

import type { OwedEntriesIntent, RecoveryJournal, RecoveryRecord } from '../src/recovery-journal.js'

const _journalIsAPort = (journal: RecoveryJournal): ConformanceRecoveryJournal => journal
const _portIsAJournal = (journal: ConformanceRecoveryJournal): RecoveryJournal => journal
const _recordIsAPort = (record: RecoveryRecord): ConformanceRecoveryRecord => record
const _portIsARecord = (record: ConformanceRecoveryRecord): RecoveryRecord => record
const _intentIsAPort = (intent: OwedEntriesIntent): ConformanceOwedEntriesIntent => intent
const _portIsAnIntent = (intent: ConformanceOwedEntriesIntent): OwedEntriesIntent => intent

expectTypeOf<RecoveryJournal>().toEqualTypeOf<ConformanceRecoveryJournal>()
expectTypeOf<RecoveryRecord>().toEqualTypeOf<ConformanceRecoveryRecord>()
expectTypeOf<OwedEntriesIntent>().toEqualTypeOf<ConformanceOwedEntriesIntent>()

const entry: RecoveryRecord = {
  publishID: 'recovery-a',
  expectedHead: null,
  commit: new Uint8Array([1]),
  commitDigest: 'digest-a',
  epoch: 2,
  requestID: 'request-a',
  request: new Uint8Array([2]),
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
        fingerprint: 'fingerprint-a',
      }),
    () => journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' }),
    () => journal.clear(entry.publishID),
    () => journal.putIntent({ owed: ['role:bob=admin'], awaitingBootstrap: null }),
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
  await journal.markPublished({ publishID: 'other', position: 'other', fingerprint: 'other' })
  expect(journal.crashed()).toBe(false)
  await expect(
    journal.markPublished({
      publishID: entry.publishID,
      position: 'position-a',
      fingerprint: 'fingerprint-a',
    }),
  ).rejects.toThrow('Recovery journal crashed')
  expect(journal.record()).toEqual(entry)
  expect(journal.trace()).toEqual([])
  journal.revive()
  await journal.markPublished({
    publishID: entry.publishID,
    position: 'position-a',
    fingerprint: 'fingerprint-a',
  })
  expect(journal.record()).toEqual({
    ...entry,
    position: 'position-a',
    fingerprint: 'fingerprint-a',
  })
})

test('fault injection applies to every journal method', async () => {
  const owed = { owed: ['role:bob=admin'], awaitingBootstrap: null }
  const operations = [
    { method: 'get', run: (journal: MemoryRecoveryJournal) => journal.get() },
    { method: 'put', run: (journal: MemoryRecoveryJournal) => journal.put(entry) },
    {
      method: 'markPublished',
      run: (journal: MemoryRecoveryJournal) =>
        journal.markPublished({
          publishID: entry.publishID,
          position: 'position-a',
          fingerprint: 'fingerprint-a',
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
        journal.putIntent({ owed: ['role:carol=admin'], awaitingBootstrap: null }),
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
  const initial = { ...entry, commit: entry.commit.slice(), request: entry.request.slice() }
  const intent = {
    inFlight: ['role:zoe=admin'],
    owed: ['role:bob=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'consumer' as const,
      entries: ['role:alice=admin'],
    },
  }
  const journal = createMemoryRecoveryJournal({ record: initial, intent })
  initial.commit[0] = 9
  initial.request[0] = 9
  intent.inFlight.push('role:carol=admin')
  intent.owed.push('role:carol=admin')
  intent.awaitingBootstrap.entries.push('role:carol=admin')
  expect(journal.record()).toEqual(entry)
  const read = journal.record()
  if (read == null) throw new Error('Missing record')
  read.commit[0] = 8
  read.request[0] = 8
  expect(journal.record()).toEqual(entry)
  const snapshot = journal.intent()
  if (snapshot?.awaitingBootstrap == null) throw new Error('Missing intent')
  snapshot.inFlight?.push('role:carol=admin')
  snapshot.owed.push('role:carol=admin')
  snapshot.awaitingBootstrap.entries.push('role:carol=admin')
  expect(await journal.getIntent()).toEqual({
    inFlight: ['role:zoe=admin'],
    owed: ['role:bob=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'consumer',
      entries: ['role:alice=admin'],
    },
  })
  await journal.putIntent(intent)
  intent.owed.push('role:zoe=admin')
  const returned = await journal.getIntent()
  if (returned?.awaitingBootstrap == null) throw new Error('Missing intent')
  returned.owed.push('role:zoe=admin')
  returned.awaitingBootstrap.entries.push('role:zoe=admin')
  expect(journal.intent()).toEqual({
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
    fingerprint: 'fingerprint-a',
  })
  await journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' })
  await journal.putIntent({ owed: [], awaitingBootstrap: null })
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
