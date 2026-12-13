import { testLogHubConformance } from '@kumiai/hub-conformance'
import { testAnchorStoreConformance, testCommitJournalConformance } from '@kumiai/rpc-conformance'

import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { DEFAULT_MAX_DEPTH, DEFAULT_MAX_RETENTION, FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'

testLogHubConformance({
  supportsInfo: true,
  label: 'CAS fixture hub',
  unsupportedChain: true,
  createHub: (options) => new FakeHub(options),
  maxRetention: DEFAULT_MAX_RETENTION,
  maxDepth: DEFAULT_MAX_DEPTH,
})

testAnchorStoreConformance({
  label: 'CAS fixture anchor store',
  createStore: createMemoryAnchorStore,
})

testCommitJournalConformance({
  label: 'CAS fixture journal',
  createJournal: createMemoryCommitJournal,
})
