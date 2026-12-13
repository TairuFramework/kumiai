import { testLogHubConformance } from '@kumiai/hub-conformance'
import {
  testAnchorStoreConformance,
  testAppCursorStoreConformance,
  testCommitJournalConformance,
  testRegistrationStoreConformance,
} from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'

import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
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

testRegistrationStoreConformance({
  label: 'memory peer registration store',
  createFixture: async () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      store: fixture.stores.registrationStore,
      reopen: async () => (await fixture.reopen()).registrationStore,
      rejectNext: fixture.rejectRegistration,
    }
  },
})

testAppCursorStoreConformance({
  label: 'memory peer app cursor store',
  createFixture: async () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      store: fixture.stores.appCursorStore,
      reopen: async () => (await fixture.reopen()).appCursorStore,
      rejectNext: fixture.rejectCursor,
    }
  },
})

testAppCursorStoreConformance({
  label: 'peer fixture app cursor store',
  createFixture: async () => {
    const store = createMemoryAppCursorStore()
    return { store, reopen: store.reopen, rejectNext: store.rejectNext }
  },
})

testAnchorStoreConformance({
  label: 'memory peer anchor store',
  createStore: () => {
    const fixture = createMemoryPeerStoresFixture()
    return {
      ...fixture.stores.anchorStore,
      reopen: async () => (await fixture.reopen()).anchorStore,
    }
  },
})
