import { deserialize, serialize } from 'node:v8'
import {
  testCommitJournalConformance,
  testCommitReadmissionConformance,
} from '@kumiai/rpc-conformance'

import { createMemoryCommitJournal, type MemoryCommitJournal } from './fixtures/journal.js'

testCommitJournalConformance({
  label: 'rpc host journal',
  createJournal: createMemoryCommitJournal,
})

testCommitJournalConformance({
  label: 'serialised host journal',
  createJournal() {
    let bytes = serialize({ slot: null, kept: [] })
    const change = async (work: (journal: MemoryCommitJournal) => Promise<void>) => {
      const journal = createMemoryCommitJournal(deserialize(bytes))
      await work(journal)
      bytes = serialize({ slot: journal.slot(), kept: journal.kept() })
    }
    return {
      get: () => createMemoryCommitJournal(deserialize(bytes)).get(),
      listRefused: () => createMemoryCommitJournal(deserialize(bytes)).listRefused(),
      put: (entry) => change((journal) => journal.put(entry)),
      markAccepted: (params) => change((journal) => journal.markAccepted(params)),
      clear: (params) => change((journal) => journal.clear(params)),
      acceptRefused: (params) => change((journal) => journal.acceptRefused(params)),
      forgetRefused: () => change((journal) => journal.forgetRefused()),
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
