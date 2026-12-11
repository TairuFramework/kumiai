import { deserialize, serialize } from 'node:v8'
import { testCommitJournalConformance } from '@kumiai/rpc-conformance'

import { createMemoryCommitJournal } from './fixtures/journal.js'

testCommitJournalConformance({
  label: 'rpc host journal',
  createJournal: createMemoryCommitJournal,
})

testCommitJournalConformance({
  label: 'serialised host journal',
  createJournal() {
    let bytes: Uint8Array | null = null
    const load = () => {
      return createMemoryCommitJournal({ slot: bytes == null ? null : deserialize(bytes) })
    }
    return {
      async put(entry) {
        const journal = load()
        await journal.put(entry)
        bytes = serialize(await journal.get())
      },
      async get() {
        return await load().get()
      },
      async markAccepted(params) {
        const journal = load()
        await journal.markAccepted(params)
        bytes = serialize(await journal.get())
      },
      async clear(publishID) {
        const journal = load()
        await journal.clear(publishID)
        bytes = serialize(await journal.get())
      },
    }
  },
})
