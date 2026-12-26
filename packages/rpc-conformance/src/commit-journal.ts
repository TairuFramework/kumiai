import { describe, expect, test } from 'vitest'

export type ConformanceCommitKind = 'ledger' | 'invite' | 'remove' | 'renew'

export type ConformanceJournalEntry = {
  publishID: string
  expectedHead: string | null
  epoch: number
  transition?: {
    rotation: Uint8Array
    handover: Uint8Array | null
    delegation: Uint8Array | null
  }
  acceptedAs?: string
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

export type ConformanceCommitJournalOutcome = 'installed' | 'rebuilding' | 'lost' | 'recovered'

export type ConformanceCommitJournalClearParams = {
  publishID: string
  outcome: ConformanceCommitJournalOutcome
}

export type ConformanceCommitJournal = {
  put(entry: ConformanceJournalEntry): Promise<void>
  get(): Promise<ConformanceJournalEntry | null>
  markAccepted(params: ConformanceCommitJournalMarkAcceptedParams): Promise<void>
  clear(params: ConformanceCommitJournalClearParams): Promise<void>
}

export type CommitJournalConformanceParams = {
  label: string
  createJournal(): ConformanceCommitJournal
}

export function testCommitJournalConformance(params: CommitJournalConformanceParams): void {
  describe(`CommitJournal conformance — ${params.label}`, () => {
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

    test.each(['installed', 'rebuilding', 'lost', 'recovered'] as const)(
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
