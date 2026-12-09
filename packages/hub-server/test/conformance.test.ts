import { testHubChainConformance, testHubStoreConformance } from '@kumiai/hub-conformance'
import { afterEach, beforeEach, describe, vi } from 'vitest'

import { createMemoryStore } from '../src/memoryStore.js'
import { createReapingStore } from './helpers/reaping-store.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 16
const MAX_KEYPACKAGES = 3
const MAX_SUBSCRIPTIONS = 4

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
afterEach(() => vi.useRealTimers())

describe.each([false, true])('store conformance (decorated: %s)', (decorate) => {
  testHubChainConformance({
    createStore: (options) => {
      const store = createMemoryStore(options)
      return decorate ? createReapingStore({ store: Object.freeze(store) }) : store
    },
  })

  testHubStoreConformance({
    setTime: (milliseconds) => vi.setSystemTime(milliseconds),
    createStore: () => {
      const store = createMemoryStore({
        maxDepth: MAX_DEPTH,
        retention: { max: MAX_RETENTION },
        maxKeyPackagesPerDID: MAX_KEYPACKAGES,
        maxSubscriptionsPerDID: MAX_SUBSCRIPTIONS,
      })
      return decorate ? createReapingStore({ store: Object.freeze(store) }) : store
    },
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
    maxKeyPackagesPerDID: MAX_KEYPACKAGES,
    maxSubscriptionsPerDID: MAX_SUBSCRIPTIONS,
  })
})
