import { describe, expect, test } from 'vitest'

export type ConformanceAbandonedPublication = {
  position: string
  commitDigest: string
}

export type ConformanceRecoveryJournalForgetAbandonedBeforeParams = {
  position: string
}

export type ConformanceRecoveryRecord = {
  publishID: string
  expectedHead: string | null
  commit: Uint8Array
  commitDigest: string
  epoch: number
  requestID: string
  request: Uint8Array
  position?: string
  fingerprint?: string
  abandoned?: true
  freshIn?: string
}

export type ConformanceOwedEntriesIntent = {
  inFlight?: Array<string>
  owed: Array<string>
  awaitingBootstrap: {
    publishID: string
    attemptID: string
    trigger: 'automatic' | 'consumer'
    entries: Array<string>
  } | null
}

export type ConformanceRecoveryJournal = {
  get(): Promise<ConformanceRecoveryRecord | null>
  put(record: ConformanceRecoveryRecord): Promise<void>
  markPublished(params: { publishID: string; position: string; fingerprint: string }): Promise<void>
  markAbandoned(params: { publishID: string; position: string }): Promise<void>
  clear(publishID: string): Promise<void>
  abandoned(): Promise<Array<ConformanceAbandonedPublication>>
  forgetAbandonedBefore(
    params: ConformanceRecoveryJournalForgetAbandonedBeforeParams,
  ): Promise<void>
  getIntent(): Promise<ConformanceOwedEntriesIntent | null>
  putIntent(intent: ConformanceOwedEntriesIntent): Promise<void>
  clearIntent(): Promise<void>
}

export type RecoveryJournalConformanceParams = {
  label: string
  createJournal(): ConformanceRecoveryJournal
}

function record(publishID = 'recovery-a'): ConformanceRecoveryRecord {
  return {
    publishID,
    expectedHead: null,
    commit: new Uint8Array([1, 2]),
    commitDigest: 'digest-a',
    epoch: 2,
    requestID: 'request-a',
    request: new Uint8Array([3, 4]),
  }
}

function intent(): ConformanceOwedEntriesIntent {
  return {
    owed: ['role:bob=admin'],
    awaitingBootstrap: {
      publishID: 'recovery-a',
      attemptID: 'attempt-a',
      trigger: 'automatic',
      entries: ['role:alice=admin'],
    },
  }
}

export function testRecoveryJournalConformance({
  label,
  createJournal,
}: RecoveryJournalConformanceParams): void {
  describe(`RecoveryJournal conformance - ${label}`, () => {
    test('an empty journal holds no record and no intent', async () => {
      const journal = createJournal()
      expect(await journal.get()).toBeNull()
      expect(await journal.getIntent()).toBeNull()
    })

    test('a put record reads back equal and is not aliased', async () => {
      const journal = createJournal()
      const entry = record()
      await journal.put(entry)
      expect(await journal.get()).toEqual(record())
      entry.commit[0] = 9
      entry.request[0] = 9
      const read = await journal.get()
      expect(read).toEqual(record())
      if (read == null) throw new Error('Missing record')
      read.commit[0] = 8
      read.request[0] = 8
      expect(await journal.get()).toEqual(record())
    })

    test('putting the same record twice is idempotent', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.put(record())
      expect(await journal.get()).toEqual(record())
    })

    test.each([
      { expectedHead: 'different-head' },
      { commit: new Uint8Array([9]) },
      { commitDigest: 'different-digest' },
      { epoch: 9 },
      { requestID: 'different-request' },
      { request: new Uint8Array([9]) },
      { freshIn: 'different-session' },
    ])('put refuses a different payload under the same publication: %j', async (change) => {
      for (const abandoned of [false, true]) {
        const journal = createJournal()
        await journal.put(record())
        if (abandoned)
          await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
        const before = await journal.get()
        const identities = await journal.abandoned()
        await expect(journal.put({ ...record(), ...change })).rejects.toThrow()
        expect(await journal.get()).toEqual(before)
        expect(await journal.abandoned()).toEqual(identities)
      }
    })

    test.each([
      { position: 'position-a' },
      { fingerprint: 'fingerprint-a' },
      { abandoned: true as const },
    ])('put refuses records carrying outcome fields: %j', async (outcome) => {
      const journal = createJournal()
      await expect(journal.put({ ...record(), ...outcome })).rejects.toThrow()
      expect(await journal.get()).toBeNull()
      expect(await journal.abandoned()).toEqual([])
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      const before = await journal.get()
      await expect(journal.put({ ...record('recovery-b'), ...outcome })).rejects.toThrow()
      expect(await journal.get()).toEqual(before)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', commitDigest: 'digest-a' },
      ])
    })

    test('an abandoned record cannot be marked published', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      const before = await journal.get()
      await expect(
        journal.markPublished({
          publishID: 'recovery-a',
          position: 'position-a',
          fingerprint: 'fingerprint-a',
        }),
      ).rejects.toThrow()
      expect(await journal.get()).toEqual(before)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', commitDigest: 'digest-a' },
      ])
    })

    test('abandonment cannot overwrite a different published position', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markPublished({
        publishID: 'recovery-a',
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      })
      const before = await journal.get()
      await expect(
        journal.markAbandoned({ publishID: 'recovery-a', position: 'position-b' }),
      ).rejects.toThrow()
      expect(await journal.get()).toEqual(before)
      expect(await journal.abandoned()).toEqual([])
    })

    test('a put never replaces an open record of another publication', async () => {
      const journal = createJournal()
      await journal.put(record())
      await expect(journal.put(record('recovery-b'))).rejects.toThrow()
      expect(await journal.get()).toEqual(record())
    })

    test('a put replaces an abandoned record', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      await journal.put(record('recovery-b'))
      expect(await journal.get()).toEqual(record('recovery-b'))
    })

    test('abandoned identities survive replacement, markers and clear with isolated snapshots', async () => {
      const journal = createJournal()
      expect(await journal.abandoned()).toEqual([])
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      const expected = [{ position: 'position-a', commitDigest: 'digest-a' }]
      expect(await journal.abandoned()).toEqual(expected)
      await journal.put(record('recovery-b'))
      const read = await journal.abandoned()
      const identity = read[0]
      if (identity == null) throw new Error('Missing abandoned identity')
      identity.commitDigest = 'changed'
      read.push({ position: 'outside', commitDigest: 'outside' })
      expect(await journal.abandoned()).toEqual(expected)
      await journal.markPublished({
        publishID: 'recovery-b',
        position: 'position-b',
        fingerprint: 'fp',
      })
      expect(await journal.abandoned()).toEqual(expected)
      await journal.markAbandoned({ publishID: 'recovery-b', position: 'position-b' })
      expect(await journal.get()).toEqual({
        ...record('recovery-b'),
        position: 'position-b',
        fingerprint: 'fp',
        abandoned: true,
      })
      expected.push({ position: 'position-b', commitDigest: 'digest-a' })
      expect(await journal.abandoned()).toEqual(expected)
      await journal.clear('recovery-b')
      await journal.clear('recovery-b')
      await journal.clearIntent()
      expect(await journal.get()).toBeNull()
      expect(await journal.abandoned()).toEqual(expected)
    })

    test('abandonment atomically remembers the matching identity before replacement is allowed', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'wrong', position: 'wrong' })
      expect(await journal.abandoned()).toEqual([])
      await expect(journal.put(record('recovery-b'))).rejects.toThrow()
      const marker = { publishID: 'recovery-a', position: 'position-a' }
      await journal.markAbandoned(marker)
      await journal.markAbandoned(marker)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', commitDigest: 'digest-a' },
      ])
      await journal.put(record('recovery-b'))
      await journal.markAbandoned(marker)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', commitDigest: 'digest-a' },
      ])
    })

    test('pruning removes only identities strictly before the durable cursor and is idempotent', async () => {
      const journal = createJournal()
      for (const position of ['000003', '000001', '000002']) {
        await journal.put(record(position))
        await journal.markAbandoned({ publishID: position, position })
      }
      await journal.forgetAbandonedBefore({ position: '000002' })
      await journal.forgetAbandonedBefore({ position: '000002' })
      expect(new Set(await journal.abandoned())).toEqual(
        new Set([
          { position: '000003', commitDigest: 'digest-a' },
          { position: '000002', commitDigest: 'digest-a' },
        ]),
      )
      expect(await journal.get()).toMatchObject({ publishID: '000002', abandoned: true })
      await journal.forgetAbandonedBefore({ position: '000004' })
      expect(await journal.abandoned()).toEqual([])
      await journal.markAbandoned({ publishID: '000002', position: '000002' })
      expect(await journal.abandoned()).toEqual([])
    })

    test('marking published binds position and fingerprint only on the matching record', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markPublished({
        publishID: 'recovery-b',
        position: 'wrong',
        fingerprint: 'wrong',
      })
      expect(await journal.get()).toEqual(record())
      const marker = {
        publishID: 'recovery-a',
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      }
      await journal.markPublished(marker)
      await journal.markPublished(marker)
      expect(await journal.get()).toEqual({
        ...record(),
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      })
      await journal.put(record())
      expect(await journal.get()).toEqual({
        ...record(),
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      })
    })

    test('marking abandoned keeps the record with its position', async () => {
      const journal = createJournal()
      await journal.put(record())
      const marker = { publishID: 'recovery-a', position: 'position-a' }
      await journal.markAbandoned(marker)
      await journal.markAbandoned(marker)
      expect(await journal.get()).toEqual({ ...record(), position: 'position-a', abandoned: true })
    })

    test('marking abandoned with another publishID changes nothing', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-b', position: 'wrong' })
      expect(await journal.get()).toEqual(record())
    })

    test('a record keeps its freshIn marker through markPublished and markAbandoned', async () => {
      const journal = createJournal()
      const entry = { ...record(), freshIn: 'restart-a' }
      await journal.put(entry)
      await journal.markPublished({
        publishID: entry.publishID,
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      })
      expect(await journal.get()).toEqual({
        ...entry,
        position: 'position-a',
        fingerprint: 'fingerprint-a',
      })
      await journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' })
      expect(await journal.get()).toEqual({
        ...entry,
        position: 'position-a',
        fingerprint: 'fingerprint-a',
        abandoned: true,
      })
    })

    test('clearing only removes the matching record', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.clear('recovery-b')
      expect(await journal.get()).toEqual(record())
      await journal.clear('recovery-a')
      await journal.clear('recovery-a')
      expect(await journal.get()).toBeNull()
    })

    test('a stale clear never removes a replacement record', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      await journal.put(record('recovery-b'))
      await journal.clear('recovery-a')
      await journal.clear('recovery-a')
      expect(await journal.get()).toEqual(record('recovery-b'))
    })

    test('an intent round-trips entries still in flight', async () => {
      const journal = createJournal()
      const entry = { ...intent(), inFlight: ['role:carol=admin'] }
      await journal.putIntent(entry)
      expect(await journal.getIntent()).toEqual(entry)
    })

    test('putting the same intent twice is idempotent', async () => {
      const journal = createJournal()
      await journal.putIntent(intent())
      await journal.putIntent(intent())
      expect(await journal.getIntent()).toEqual(intent())
    })

    test('the intent outlives the record', async () => {
      const journal = createJournal()
      await journal.putIntent(intent())
      await journal.put(record())
      await journal.clear('recovery-a')
      expect(await journal.getIntent()).toEqual(intent())
    })

    test('a later put keeps the intent', async () => {
      const journal = createJournal()
      await journal.putIntent(intent())
      await journal.put(record())
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      await journal.put(record('recovery-b'))
      expect(await journal.getIntent()).toEqual(intent())
    })

    test('clearing the intent is idempotent and leaves the record alone', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.putIntent(intent())
      await journal.clearIntent()
      await journal.clearIntent()
      expect(await journal.getIntent()).toBeNull()
      expect(await journal.get()).toEqual(record())
    })
  })
}
