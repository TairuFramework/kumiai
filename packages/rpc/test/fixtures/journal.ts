import type {
  CommitJournal,
  CommitJournalClearParams,
  CommitReadmission,
  JournalEntry,
} from '../../src/commit.js'

export type MemoryCommitJournal = CommitJournal & {
  slot: () => JournalEntry | null
  puts: () => number
  putWhileOccupied: () => number
}

export type MemoryCommitJournalOptions = {
  trace?: Array<string>
  slot?: JournalEntry | null
  onMarkAccepted?: () => void
  readmit?: (entry: JournalEntry) => Promise<CommitReadmission>
}

export function createMemoryCommitJournal(
  options: MemoryCommitJournalOptions = {},
): MemoryCommitJournal {
  const trace = options.trace
  let entry: JournalEntry | null = structuredClone(options.slot ?? null)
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
    async clear({ publishID }: CommitJournalClearParams) {
      if (entry?.publishID !== publishID) return
      trace?.push(`journal.clear:${publishID}`)
      entry = null
    },
    async readmit({ publishID }) {
      if (entry?.publishID !== publishID) throw new Error('No stored commit with this publish ID')
      trace?.push(`journal.readmit:${publishID}`)
      return (await options.readmit?.(structuredClone(entry))) ?? 'admitted'
    },
    slot: () => structuredClone(entry),
    puts: () => puts,
    putWhileOccupied: () => putWhileOccupied,
  }
}
