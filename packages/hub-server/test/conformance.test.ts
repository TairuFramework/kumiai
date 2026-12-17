import { testHubChainConformance, testHubStoreConformance } from '@kumiai/hub-conformance'
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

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

describe('strict store without chain support', () => {
  testHubStoreConformance({
    supportsChains: false,
    maxRetention: MAX_RETENTION,
    createStore: () => {
      const base = createMemoryStore()
      const unsupported = async () => {
        throw new Error('Chains are unsupported')
      }
      return {
        ...base,
        registerChain: unsupported,
        bindTopics: unsupported,
        recordProof: unsupported,
        recordRendezvousProof: unsupported,
        adoptByController: unsupported,
        getChainVersion: async () => null,
        getChainView: async () => null,
        getChain: async () => null,
        getNode: async () => null,
        getProof: async () => null,
        getTopicBinding: async () => null,
        findAcceptedRotation: async () => null,
        listPendingChains: async () => [],
        fetchPending: async () => ({ messages: [], cursor: null }),
      }
    },
    setTime: (milliseconds) => vi.setSystemTime(milliseconds),
  })
})

test('store identity lasts for exactly one log lifetime', async () => {
  const store = createMemoryStore()
  const originalID = await store.storeID()
  expect(originalID).toEqual(expect.stringMatching(/^[\x21-\x7e]+$/))
  expect(await store.storeID()).toBe(originalID)
  expect(await createReapingStore({ store }).storeID()).toBe(originalID)
  const freshMemory = createMemoryStore()
  expect(await freshMemory.storeID()).not.toBe(originalID)
})
