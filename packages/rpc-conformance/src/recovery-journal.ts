import { describe, expect, test } from 'vitest'

export type ConformanceAbandonedPublication = {
  position: string
  identity: Uint8Array
}

export type ConformanceRecoveryJournalForgetAbandonedBeforeParams = {
  position: string
}

export type ConformanceRecoveryRecord = {
  publishID: string
  identity: Uint8Array
  content: Uint8Array
  position: string | null
  fingerprint: Uint8Array | null
  abandoned: boolean
}

export type ConformanceOwedEntriesIntent = Uint8Array

export type ConformanceRecoveryJournal = {
  get(): Promise<ConformanceRecoveryRecord | null>
  put(params: { publishID: string; identity: Uint8Array; content: Uint8Array }): Promise<void>
  markPublished(params: {
    publishID: string
    position: string
    fingerprint: Uint8Array
  }): Promise<void>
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
    identity: new Uint8Array(32).fill(1),
    content: new Uint8Array([255, 254, 0]),
    position: null,
    fingerprint: null,
    abandoned: false,
  }
}

function intent(): Uint8Array {
  return new Uint8Array([255, 0, 128])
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
      entry.identity[0] = 9
      entry.content[0] = 9
      const read = await journal.get()
      expect(read).toEqual(record())
      if (read == null) throw new Error('Missing record')
      read.identity[0] = 8
      read.content[0] = 8
      expect(await journal.get()).toEqual(record())
    })

    test('content and identity are returned byte for byte', async () => {
      const journal = createJournal()
      const entry = record()
      await journal.put({
        publishID: entry.publishID,
        identity: entry.identity,
        content: entry.content,
      })
      expect(await journal.get()).toEqual(entry)
    })

    test('returned fingerprint and abandoned identity bytes do not alias stored rows', async () => {
      const journal = createJournal()
      await journal.put(record())
      const fingerprint = new Uint8Array(32).fill(2)
      await journal.markPublished({ publishID: 'recovery-a', position: 'position-a', fingerprint })
      fingerprint[0] = 9
      const read = await journal.get()
      if (read?.fingerprint == null) throw new Error('Missing fingerprint')
      expect(read.fingerprint).toEqual(new Uint8Array(32).fill(2))
      read.fingerprint[0] = 8
      expect((await journal.get())?.fingerprint).toEqual(new Uint8Array(32).fill(2))
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      const abandoned = await journal.abandoned()
      abandoned[0]?.identity.fill(9)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', identity: record().identity },
      ])
    })

    test('forgetAbandonedBefore compares positions as strings', async () => {
      const journal = createJournal()
      for (const position of ['2', '10']) {
        await journal.put(record(position))
        await journal.markAbandoned({ publishID: position, position })
      }
      await journal.forgetAbandonedBefore({ position: '2' })
      expect(await journal.abandoned()).toEqual([{ position: '2', identity: record().identity }])
    })

    test('returned intent bytes do not alias stored rows', async () => {
      const journal = createJournal()
      const entry = intent()
      await journal.putIntent(entry)
      entry[0] = 9
      const read = await journal.getIntent()
      expect(read).toEqual(intent())
      read?.fill(8)
      expect(await journal.getIntent()).toEqual(intent())
    })

    test('byte subclasses with view slices cannot mutate stored records, intents or abandoned identities', async () => {
      class ViewBytes extends Uint8Array {
        override slice(start?: number, end?: number): Uint8Array<ArrayBuffer> {
          return this.subarray(start, end)
        }
      }

      const journal = createJournal()
      const identity = new ViewBytes(record().identity)
      const content = new ViewBytes(record().content)
      const fingerprint = new ViewBytes(new Uint8Array(32).fill(2))
      const owed = new ViewBytes(intent())
      await journal.put({ publishID: 'recovery-a', identity, content })
      await journal.markPublished({ publishID: 'recovery-a', position: 'position-a', fingerprint })
      await journal.putIntent(owed)
      await journal.markAbandoned({ publishID: 'recovery-a', position: 'position-a' })
      const expected = {
        ...record(),
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
        abandoned: true,
      }
      const expectedAbandoned = [{ position: 'position-a', identity: record().identity }]
      const read = await journal.get()
      const readIntent = await journal.getIntent()
      const abandoned = await journal.abandoned()
      if (read?.fingerprint == null || readIntent == null || abandoned[0] == null) {
        throw new Error('Missing journal bytes')
      }

      read.identity.fill(8)
      read.content.fill(8)
      read.fingerprint.fill(8)
      readIntent.fill(8)
      abandoned[0].identity.fill(8)
      expect.soft(await journal.get()).toEqual(expected)
      expect.soft(await journal.getIntent()).toEqual(intent())
      expect.soft(await journal.abandoned()).toEqual(expectedAbandoned)

      identity.fill(9)
      content.fill(9)
      fingerprint.fill(9)
      owed.fill(9)
      expect.soft(await journal.get()).toEqual(expected)
      expect.soft(await journal.getIntent()).toEqual(intent())
      expect.soft(await journal.abandoned()).toEqual(expectedAbandoned)
    })

    test('duplicate puts compare byte values independently of array prototypes', async () => {
      class HostBytes extends Uint8Array {}

      const journal = createJournal()
      const entry = record()
      await journal.put(entry)
      await journal.put({
        publishID: entry.publishID,
        identity: new HostBytes(entry.identity),
        content: new HostBytes(entry.content),
      })
      expect(await journal.get()).toEqual(entry)
    })

    test('putting the same record twice is idempotent', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.put(record())
      expect(await journal.get()).toEqual(record())
    })

    test.each([{ identity: new Uint8Array(32).fill(9) }, { content: new Uint8Array([9]) }])(
      'put refuses a different payload under the same publication: %j',
      async (change) => {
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
      },
    )

    test.each([
      { position: 'position-a' },
      { fingerprint: new Uint8Array(32).fill(2) },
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
        { position: 'position-a', identity: new Uint8Array(32).fill(1) },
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
          fingerprint: new Uint8Array(32).fill(2),
        }),
      ).rejects.toThrow()
      expect(await journal.get()).toEqual(before)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', identity: new Uint8Array(32).fill(1) },
      ])
    })

    test('abandonment cannot overwrite a different published position', async () => {
      const journal = createJournal()
      await journal.put(record())
      await journal.markPublished({
        publishID: 'recovery-a',
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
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
      const expected = [{ position: 'position-a', identity: new Uint8Array(32).fill(1) }]
      expect(await journal.abandoned()).toEqual(expected)
      await journal.put(record('recovery-b'))
      const read = await journal.abandoned()
      const identity = read[0]
      if (identity == null) throw new Error('Missing abandoned identity')
      identity.identity[0] = 9
      read.push({ position: 'outside', identity: new Uint8Array(32).fill(9) })
      expect(await journal.abandoned()).toEqual(expected)
      await journal.markPublished({
        publishID: 'recovery-b',
        position: 'position-b',
        fingerprint: new Uint8Array(32).fill(2),
      })
      expect(await journal.abandoned()).toEqual(expected)
      await journal.markAbandoned({ publishID: 'recovery-b', position: 'position-b' })
      expect(await journal.get()).toEqual({
        ...record('recovery-b'),
        position: 'position-b',
        fingerprint: new Uint8Array(32).fill(2),
        abandoned: true,
      })
      expected.push({ position: 'position-b', identity: new Uint8Array(32).fill(1) })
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
        { position: 'position-a', identity: new Uint8Array(32).fill(1) },
      ])
      await journal.put(record('recovery-b'))
      await journal.markAbandoned(marker)
      expect(await journal.abandoned()).toEqual([
        { position: 'position-a', identity: new Uint8Array(32).fill(1) },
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
          { position: '000003', identity: new Uint8Array(32).fill(1) },
          { position: '000002', identity: new Uint8Array(32).fill(1) },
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
        fingerprint: new Uint8Array(32).fill(2),
      })
      expect(await journal.get()).toEqual(record())
      const marker = {
        publishID: 'recovery-a',
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
      }
      await journal.markPublished(marker)
      await journal.markPublished(marker)
      expect(await journal.get()).toEqual({
        ...record(),
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
      })
      await journal.put(record())
      expect(await journal.get()).toEqual({
        ...record(),
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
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

    test('a record keeps its opaque content through markPublished and markAbandoned', async () => {
      const journal = createJournal()
      const entry = record()
      await journal.put(entry)
      await journal.markPublished({
        publishID: entry.publishID,
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
      })
      expect(await journal.get()).toEqual({
        ...entry,
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
      })
      await journal.markAbandoned({ publishID: entry.publishID, position: 'position-a' })
      expect(await journal.get()).toEqual({
        ...entry,
        position: 'position-a',
        fingerprint: new Uint8Array(32).fill(2),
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
      const entry = intent()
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
