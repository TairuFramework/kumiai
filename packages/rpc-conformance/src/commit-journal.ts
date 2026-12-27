import { describe, expect, test } from 'vitest'

export type ConformanceCommitKind = 'ledger' | 'invite' | 'remove' | 'renew'

export type ConformanceJournalEntry = {
  replay?: boolean
  publishID: string
  expectedHead: string | null
  epoch: number
  transition?: {
    rotation: Uint8Array
    handover: Uint8Array | null
    delegation: Uint8Array | null
  }
  acceptedAs?: string
  refused?: true
  holdsLogSends?: true
  commit: Uint8Array
  tokens: Array<string>
  bodies: Array<string>
  kind: ConformanceCommitKind
  journal: Uint8Array
}
export type ConformanceCommitJournalMarkAcceptedParams = {
  publishID: string
  sequenceID: string
}

export type ConformanceCommitJournalAcceptRefusedParams = ConformanceCommitJournalMarkAcceptedParams

export type ConformanceCommitJournalOutcome =
  'installed' | 'rebuilding' | 'lost' | 'recovered' | 'refused'

export type ConformanceCommitJournalClearParams = {
  publishID: string
  outcome: ConformanceCommitJournalOutcome
}

export type ConformanceCommitJournal = {
  put(entry: ConformanceJournalEntry): Promise<void>
  get(): Promise<ConformanceJournalEntry | null>
  markAccepted(params: ConformanceCommitJournalMarkAcceptedParams): Promise<void>
  clear(params: ConformanceCommitJournalClearParams): Promise<void>
  listRefused(): Promise<Array<ConformanceJournalEntry>>
  acceptRefused(params: ConformanceCommitJournalAcceptRefusedParams): Promise<void>
  forgetRefused(): Promise<void>
}

export type ConformanceCommitReadmission = 'admitted' | 'refused'

export type CommitReadmissionHarness = {
  journal: Omit<ConformanceCommitJournal, 'forgetRefused'> & {
    readmit(params: { publishID: string }): Promise<ConformanceCommitReadmission>
  }
  createEntry(params: {
    publishID: string
  }): ConformanceJournalEntry | Promise<ConformanceJournalEntry>
}

export type CommitReadmissionConformanceParams = {
  label: string
  createHarness(params: {
    decide: () => Promise<ConformanceCommitReadmission>
  }): CommitReadmissionHarness | Promise<CommitReadmissionHarness>
  createUndecidedError(): Error
}

export type CommitJournalConformanceParams = {
  label: string
  createJournal(): ConformanceCommitJournal
}

export function testCommitJournalConformance(params: CommitJournalConformanceParams): void {
  describe(`CommitJournal conformance — ${params.label}`, () => {
    test.each([undefined, true, false])(
      'preserves replay through acceptance and refusal: %s',
      async (replay) => {
        const journal = params.createJournal()
        const entry: ConformanceJournalEntry = {
          ...(replay === undefined ? {} : { replay }),
          publishID: 'replay',
          expectedHead: null,
          epoch: 0,
          commit: new Uint8Array([1]),
          tokens: ['token'],
          bodies: ['body'],
          kind: 'ledger',
          journal: new Uint8Array([2]),
        }
        await journal.put(entry)
        expect(await journal.get()).toEqual(entry)
        await journal.clear({ publishID: entry.publishID, outcome: 'refused' })
        expect(await journal.listRefused()).toEqual([{ ...entry, refused: true }])
        await journal.acceptRefused({ publishID: entry.publishID, sequenceID: 'accepted' })
        expect(await journal.get()).toEqual({ ...entry, refused: true, acceptedAs: 'accepted' })
      },
    )
    test.each([true, false])(
      'stores isolated transition bytes, including after markAccepted (optional bytes: %s)',
      async (withOptionalBytes) => {
        const journal = params.createJournal()
        const entry: ConformanceJournalEntry = {
          publishID: 'transition-publish',
          expectedHead: 'previous-head',
          epoch: 3,
          commit: new Uint8Array([11, 0, 255]),
          tokens: ['capability'],
          bodies: ['entry'],
          kind: 'ledger',
          journal: new Uint8Array([12, 255, 0]),
          transition: {
            rotation: new Uint8Array([0, 128, 255, 1]),
            handover: withOptionalBytes ? new Uint8Array([255, 0, 129]) : null,
            delegation: withOptionalBytes ? new Uint8Array([128, 1, 0, 255]) : null,
          },
        }
        const expected = {
          ...structuredClone(entry),
          transition: {
            rotation: new Uint8Array([0, 128, 255, 1]),
            handover: withOptionalBytes ? new Uint8Array([255, 0, 129]) : null,
            delegation: withOptionalBytes ? new Uint8Array([128, 1, 0, 255]) : null,
          },
        }
        await journal.put(entry)
        entry.commit.fill(7)
        entry.journal.fill(7)
        entry.transition?.rotation.fill(7)
        entry.transition?.handover?.fill(7)
        entry.transition?.delegation?.fill(7)
        expect(await journal.get()).toStrictEqual(expected)
        const retrieved = await journal.get()
        retrieved?.commit.fill(8)
        retrieved?.journal.fill(8)
        retrieved?.transition?.rotation.fill(8)
        retrieved?.transition?.handover?.fill(8)
        retrieved?.transition?.delegation?.fill(8)
        expect(await journal.get()).toStrictEqual(expected)
        await journal.markAccepted({ publishID: entry.publishID, sequenceID: 'accepted' })
        expect(await journal.get()).toStrictEqual({ ...expected, acceptedAs: 'accepted' })
      },
    )

    test.each(['ledger', 'invite', 'remove', 'renew'] as const)(
      'keeps the kind of an entry (%s)',
      async (kind) => {
        const journal = params.createJournal()
        await journal.put({
          publishID: 'kind',
          expectedHead: null,
          epoch: 1,
          commit: new Uint8Array([1]),
          tokens: [],
          bodies: [],
          kind,
          journal: new Uint8Array([2]),
        })
        expect((await journal.get())?.kind).toBe(kind)
        await journal.markAccepted({ publishID: 'kind', sequenceID: 'accepted' })
        expect((await journal.get())?.kind).toBe(kind)
      },
    )

    test('regression guard: an entry without transition reads back without it', async () => {
      const journal = params.createJournal()
      const entry: ConformanceJournalEntry = {
        publishID: 'legacy-publish',
        expectedHead: null,
        epoch: 1,
        commit: new Uint8Array([1]),
        tokens: [],
        bodies: [],
        kind: 'invite',
        journal: new Uint8Array([2]),
      }
      await journal.put(entry)
      expect(await journal.get()).toStrictEqual(entry)
      expect(await journal.get()).not.toHaveProperty('transition')
      await journal.markAccepted({ publishID: entry.publishID, sequenceID: 'accepted' })
      expect(await journal.get()).toStrictEqual({ ...entry, acceptedAs: 'accepted' })
      expect(await journal.get()).not.toHaveProperty('transition')
    })

    const refuse = async (journal: ConformanceCommitJournal, publishID: string) => {
      const entry: ConformanceJournalEntry = {
        publishID,
        expectedHead: 'head',
        epoch: 1,
        commit: new Uint8Array([1]),
        tokens: ['capability'],
        bodies: ['entry'],
        kind: 'ledger',
        journal: new Uint8Array([2]),
        transition: { rotation: new Uint8Array([3]), handover: null, delegation: null },
      }
      await journal.put(entry)
      await journal.clear({ publishID, outcome: 'refused' })
      return { ...entry, refused: true as const }
    }

    test('keeps every entry that is cleared as refused, and no other', async () => {
      const journal = params.createJournal()
      expect(await journal.listRefused()).toEqual([])
      const kept = [await refuse(journal, 'first'), await refuse(journal, 'second')]
      expect(await journal.get()).toBeNull()
      const { refused: _refused, ...entry } = kept[0] as (typeof kept)[number]
      for (const outcome of ['installed', 'rebuilding', 'lost', 'recovered'] as const) {
        await journal.put({ ...entry, publishID: outcome })
        await journal.clear({ publishID: outcome, outcome })
      }
      await journal.put({ ...entry, publishID: 'stored' })
      await journal.clear({ publishID: 'other', outcome: 'refused' })
      const listed = await journal.listRefused()
      expect(listed).toHaveLength(2)
      expect(listed).toEqual(expect.arrayContaining(kept))
      for (const refused of listed) refused.commit.fill(9)
      expect(await journal.listRefused()).toEqual(expect.arrayContaining(kept))
      expect((await journal.get())?.publishID).toBe('stored')
    })

    test('an accepted refused entry becomes the stored entry', async () => {
      const journal = params.createJournal()
      const kept = [await refuse(journal, 'first'), await refuse(journal, 'second')]
      await journal.acceptRefused({ publishID: 'first', sequenceID: 'late' })
      expect(await journal.get()).toEqual({ ...kept[0], acceptedAs: 'late' })
      expect(await journal.listRefused()).toEqual([kept[1]])
      await journal.clear({ publishID: 'first', outcome: 'installed' })
      expect(await journal.get()).toBeNull()
      expect(await journal.listRefused()).toEqual([kept[1]])
    })

    test('rejects an unknown refused entry and an occupied journal', async () => {
      const journal = params.createJournal()
      const kept = await refuse(journal, 'first')
      const accept = (publishID: string) => journal.acceptRefused({ publishID, sequenceID: 'late' })
      await expect(accept('other')).rejects.toThrow()
      expect(await journal.get()).toBeNull()
      const { refused: _refused, ...entry } = kept
      const stored = { ...entry, publishID: 'stored' }
      await journal.put(stored)
      await expect(accept('first')).rejects.toThrow()
      expect(await journal.get()).toEqual(stored)
      expect(await journal.listRefused()).toEqual([kept])
    })

    test('forgets every refused entry and leaves the stored entry', async () => {
      const journal = params.createJournal()
      await refuse(journal, 'first')
      const { refused: _refused, ...entry } = await refuse(journal, 'second')
      const stored = { ...entry, publishID: 'stored' }
      await journal.put(stored)
      await journal.forgetRefused()
      expect(await journal.listRefused()).toEqual([])
      expect(await journal.get()).toEqual(stored)
      await expect(
        journal.acceptRefused({ publishID: 'first', sequenceID: 'late' }),
      ).rejects.toThrow()
    })

    test.each(['installed', 'rebuilding', 'lost', 'recovered', 'refused'] as const)(
      'a flagged entry retains its hold through acceptance and unrelated clears (%s)',
      async (outcome) => {
        const journal = params.createJournal()
        const entry: ConformanceJournalEntry = {
          publishID: 'held-proof',
          expectedHead: null,
          epoch: 1,
          holdsLogSends: true,
          commit: new Uint8Array([1]),
          bodies: ['proof'],
          tokens: ['capability', 'holder-grant'],
          kind: 'ledger',
          journal: new Uint8Array([2]),
        }
        await journal.put(entry)
        expect(await journal.get()).toEqual(entry)
        await journal.markAccepted({ publishID: 'other', sequenceID: 'wrong' })
        await journal.clear({ publishID: 'other', outcome })
        expect(await journal.get()).toEqual(entry)
        await journal.markAccepted({ publishID: entry.publishID, sequenceID: 'accepted' })
        expect(await journal.get()).toEqual({ ...entry, acceptedAs: 'accepted' })
        await journal.clear({ publishID: 'other', outcome })
        expect((await journal.get())?.holdsLogSends).toBe(true)
        await journal.clear({ publishID: entry.publishID, outcome })
        expect(await journal.get()).toBeNull()
        await journal.put({ ...entry, publishID: 'ordinary', holdsLogSends: undefined })
        expect((await journal.get())?.holdsLogSends).toBeUndefined()
      },
    )
  })
}

export function testCommitReadmissionConformance(params: CommitReadmissionConformanceParams): void {
  describe(`Commit readmission conformance — ${params.label}`, () => {
    const store = async (decide: () => Promise<ConformanceCommitReadmission>) => {
      let asked = 0
      const { journal, createEntry } = await params.createHarness({
        decide: async () => {
          asked += 1
          return decide()
        },
      })
      const publishID = 'stored-publish'
      await journal.put(await createEntry({ publishID }))
      const entry = await journal.get()
      expect(entry?.publishID).toBe(publishID)
      asked = 0
      return { journal, entry, publishID, asked: () => asked }
    }

    test.each(['admitted', 'refused'] as const)(
      'a decision leaves the entry unchanged (%s)',
      async (verdict) => {
        let next: ConformanceCommitReadmission = 'admitted'
        const { journal, entry, publishID, asked } = await store(async () => next)
        next = verdict
        expect(await journal.readmit({ publishID })).toBe(verdict)
        expect(asked()).toBe(1)
        expect(await journal.get()).toStrictEqual(entry)
      },
    )

    test('the same entry can be asked about again', async () => {
      let next: ConformanceCommitReadmission = 'admitted'
      const { journal, entry, publishID, asked } = await store(async () => next)
      next = 'refused'
      expect(await journal.readmit({ publishID })).toBe('refused')
      next = 'admitted'
      expect(await journal.readmit({ publishID })).toBe('admitted')
      expect(asked()).toBe(2)
      expect(await journal.get()).toStrictEqual(entry)
    })

    test('a decision that throws is passed on and leaves the entry unchanged', async () => {
      let failure: Error | undefined
      const { journal, entry, publishID } = await store(async () => {
        if (failure != null) throw failure
        return 'admitted'
      })
      failure = params.createUndecidedError()
      await expect(journal.readmit({ publishID })).rejects.toBe(failure)
      expect(await journal.get()).toStrictEqual(entry)
      failure = undefined
      expect(await journal.readmit({ publishID })).toBe('admitted')
    })

    test('an unknown publishID or an empty journal rejects and asks nobody', async () => {
      const { journal, entry, publishID, asked } = await store(async () => 'admitted')
      await expect(journal.readmit({ publishID: 'other' })).rejects.toThrow()
      expect(await journal.get()).toStrictEqual(entry)
      await journal.clear({ publishID, outcome: 'installed' })
      await expect(journal.readmit({ publishID })).rejects.toThrow()
      expect(asked()).toBe(0)
    })

    test('keeps a refused entry and does not ask about it again', async () => {
      const { journal, entry, publishID, asked } = await store(async () => 'admitted')
      await journal.clear({ publishID, outcome: 'refused' })
      expect(await journal.get()).toBeNull()
      const refused = { ...entry, refused: true }
      expect(await journal.listRefused()).toEqual([refused])
      await expect(journal.readmit({ publishID })).rejects.toThrow()
      await journal.acceptRefused({ publishID, sequenceID: 'late' })
      expect(await journal.get()).toEqual({ ...refused, acceptedAs: 'late' })
      expect(await journal.listRefused()).toEqual([])
      expect(asked()).toBe(0)
    })
  })
}
