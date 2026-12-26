import { deserialize, serialize } from 'node:v8'
import {
  testCommitJournalConformance,
  testCommitReadmissionConformance,
} from '@kumiai/rpc-conformance'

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

testCommitReadmissionConformance({
  label: 'rpc host journal',
  createHarness: ({ decide }) => ({
    journal: createMemoryCommitJournal({ readmit: decide }),
    createEntry: ({ publishID }) => ({
      publishID,
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'ledger',
      journal: new Uint8Array([2]),
    }),
  }),
  createUndecidedError: () => new Error('The host could not decide'),
})
