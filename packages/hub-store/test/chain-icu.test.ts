import { testHubChainConformance, testHubStoreConformance } from '@kumiai/hub-conformance'
import { createMemoryStore } from '@kumiai/hub-server'
import { afterEach, beforeEach, describe, expect, inject, test, vi } from 'vitest'

import { createHubStoreDefinition, getHubStore } from '../src/index.js'
import { createPostgresBackend } from './databases.js'

const url = inject('postgresICUURL')
const backend = url == null ? null : createPostgresBackend(async () => url)

describe.skipIf(backend == null)('chain authority with ICU English collation', () => {
  afterEach(async () => {
    await backend?.cleanup()
  })

  beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
  afterEach(() => vi.useRealTimers())
  test('digit cursors give identical log pages with ICU and memory ordering', async () => {
    if (backend == null) throw new Error('ICU database is unavailable')
    const db = await backend.open()
    db.register(createHubStoreDefinition({ defaultRetention: 0 }))
    const sqlStore = await getHubStore(db)
    const memoryStore = createMemoryStore()
    const topicID = 'A'.repeat(43)

    for (const store of [sqlStore, memoryStore]) {
      await store.subscribe({ subscriberDID: 'did:key:reader', topicID })
      for (const value of [1, 2, 3]) {
        await store.publish({
          senderDID: 'did:key:sender',
          topicID,
          payload: new Uint8Array([value]),
          retain: 'log',
        })
      }
    }

    for (const after of [
      '0',
      '000000000001',
      '000000000002',
      '000000000003',
      '9',
      '1'.repeat(64),
    ]) {
      const param = { subscriberDID: 'did:key:reader', topicID, after, limit: 1 }
      const actual = await sqlStore.fetchTopic(param)
      const expected = await memoryStore.fetchTopic(param)

      expect(actual.messages.map((message) => message.sequenceID)).toEqual(
        expected.messages.map((message) => message.sequenceID),
      )
      expect(actual.head).toBe(expected.head)
      expect(actual.oldest).toBe(expected.oldest)
      expect(actual.gap).toBe(expected.gap)
    }
  })

  testHubStoreConformance({
    setTime: (milliseconds) => vi.setSystemTime(milliseconds),
    maxRetention: 2592000,
    maxDepth: 16,
    maxKeyPackagesPerDID: 3,
    maxSubscriptionsPerDID: 4,
    createStore: async () => {
      if (backend == null) throw new Error('ICU database is unavailable')
      const db = await backend.open()
      db.register(
        createHubStoreDefinition({
          defaultRetention: 0,
          maxRetention: 2592000,
          maxDepth: 16,
          maxKeyPackagesPerDID: 3,
          maxSubscriptionsPerDID: 4,
        }),
      )
      return await getHubStore(db)
    },
  })

  testHubChainConformance({
    createStore: async (options) => {
      if (backend == null) throw new Error('ICU database is unavailable')
      const db = await backend.open()
      db.register(createHubStoreDefinition(options))
      return await getHubStore(db)
    },
  })
})
