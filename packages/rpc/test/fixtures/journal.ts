import type {
  CommitJournal,
  CommitJournalClearParams,
  CommitJournalStore,
  CommitReadmission,
  JournalEntry,
} from '../../src/commit.js'

export type MemoryCommitJournal = CommitJournal &
  CommitJournalStore & {
    kept: () => Array<JournalEntry>
    slot: () => JournalEntry | null
    puts: () => number
    putWhileOccupied: () => number
  }

export type MemoryCommitJournalOptions = {
  trace?: Array<string>
  slot?: JournalEntry | null
  kept?: Array<JournalEntry>
  onMarkAccepted?: () => void
  readmit?: (entry: JournalEntry) => Promise<CommitReadmission>
}

export function createMemoryCommitJournal(
  options: MemoryCommitJournalOptions = {},
): MemoryCommitJournal {
  const trace = options.trace
  let entry: JournalEntry | null = structuredClone(options.slot ?? null)
  let refused: Array<JournalEntry> = structuredClone(options.kept ?? [])
  let puts = 0
  let putWhileOccupied = 0

  return {
    async put(next: JournalEntry) {
      trace?.push(`journal.put:${next.publishID}`)
      puts += 1
      if (entry != null) putWhileOccupied += 1
      entry = structuredClone(next)
    },
    async markAccepted({ publishID, sequenceID }) {
      options.onMarkAccepted?.()
      if (entry?.publishID !== publishID) return
      trace?.push(`journal.markAccepted:${publishID}`)
      entry = { ...entry, acceptedAs: sequenceID }
    },
    async get() {
      return structuredClone(entry)
    },
    async clear({ publishID, outcome }: CommitJournalClearParams) {
      if (entry?.publishID !== publishID) return
      trace?.push(`journal.clear:${publishID}`)
      if (outcome === 'refused') refused.push({ ...entry, refused: true })
      entry = null
    },
    async listRefused() {
      return structuredClone(refused)
    },
    async acceptRefused({ publishID, sequenceID }) {
      const accepted = refused.find((kept) => kept.publishID === publishID)
      if (accepted == null) throw new Error('No refused commit with this publish ID')
      if (entry != null) throw new Error('Another commit is stored')
      trace?.push(`journal.acceptRefused:${publishID}`)
      entry = { ...accepted, acceptedAs: sequenceID }
      refused = refused.filter((kept) => kept !== accepted)
    },
    async forgetRefused() {
      refused = []
    },
    async readmit({ publishID }) {
      if (entry?.publishID !== publishID) throw new Error('No stored commit with this publish ID')
      trace?.push(`journal.readmit:${publishID}`)
      return (await options.readmit?.(structuredClone(entry))) ?? 'admitted'
    },
    kept: () => structuredClone(refused),
    slot: () => structuredClone(entry),
    puts: () => puts,
    putWhileOccupied: () => putWhileOccupied,
  }
}
