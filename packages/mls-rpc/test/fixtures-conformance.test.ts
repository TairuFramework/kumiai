import { testLogHubConformance } from '@kumiai/hub-conformance'
import {
  testAnchorStoreConformance,
  testAppCursorStoreConformance,
  testCommitJournalConformance,
  testCommitReadmissionConformance,
  testRegistrationStoreConformance,
} from '@kumiai/rpc-conformance'
import { createMemoryPeerStoresFixture } from '@kumiai/rpc-testing'
import { expect, test } from 'vitest'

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

testCommitReadmissionConformance({
  label: 'CAS fixture journal',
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

test('anchored cursor authority validation survives reopen', async () => {
  const store = createMemoryAppCursorStore({ anchored: true })
  const key = { source: 'hub:store', topicID: 'topic' }
  const exact = { ...key, authority: { audience: 'hub', chainID: 'chain', nodeID: 'node' } }
  for (const view of [store, await store.reopen()]) {
    await expect(view.load(key)).rejects.toThrow(/authority/)
    await expect(view.save({ ...key, position: '0001' })).rejects.toThrow(/authority/)
    await view.save({ ...exact, position: '0001' })
    expect(await view.load(exact)).toBe('0001')
  }
})
