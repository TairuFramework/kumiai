import { testHubChainConformance, testHubStoreConformance } from '@kumiai/hub-conformance'
import { afterEach, beforeEach, describe, inject, vi } from 'vitest'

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
