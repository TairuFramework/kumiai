import {
  type ConformanceLogHub,
  type ConformanceReceiveSubscription,
  testLogHubConformance,
} from '@kumiai/hub-conformance'
import type { HubStore, StoredMessage } from '@kumiai/hub-protocol'
import { TopicNotBoundError } from '@kumiai/hub-protocol'

import { createMemoryStore } from '../src/memoryStore.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 6

function pollingReceive(store: HubStore, recipientDID: string): ConformanceReceiveSubscription {
  let stopped = false
  let after: string | undefined
  return {
    async *[Symbol.asyncIterator](): AsyncGenerator<StoredMessage> {
      while (!stopped) {
        const result = await store.fetch(after == null ? { recipientDID } : { recipientDID, after })
        for (const message of result.messages) yield message
        if (result.cursor != null) after = result.cursor
        if (result.messages.length === 0) {
          await new Promise((resolve) => setTimeout(resolve, 2))
        }
      }
    },
    return: () => {
      stopped = true
    },
  }
}

function createStoreAsLogHub(options: {
  maxRetention: number
  maxDepth: number
}): ConformanceLogHub {
  const store = createMemoryStore({
    maxDepth: options.maxDepth,
    retention: { max: options.maxRetention },
  })
  return {
    info: async () => ({ storeID: await store.storeID() }),
    subscribe: async ({ subscriberDID, topicID, ...subscribeOptions }) => {
      subscribeOptions.ownerSignal?.throwIfAborted()
      if (subscribeOptions.requireBound !== undefined)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (subscribeOptions.proof != null) {
        await subscribeOptions.proof()
        throw new Error('Store adapter does not support chain proofs')
      }
      await store.subscribe({ subscriberDID, topicID, retention: subscribeOptions?.retention })
    },
    unsubscribe: async ({ subscriberDID, topicID }) => {
      await store.unsubscribe({ subscriberDID, topicID })
    },
    publish: async (params) => {
      if (params.proof != null) await params.proof()
      if (params.node !== undefined || params.proof != null || params.transition != null)
        throw new Error('Store adapter does not support chain publishes')
      return await store.publish(params)
    },
    fetchTopic: async (params) => {
      if (params.requireBound !== undefined)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (params.proof != null) await params.proof()
      if (
        params.node !== undefined ||
        params.proof != null ||
        params.liveHead === true ||
        params.bound === true
      )
        throw new Error('Store adapter does not support chain fetches')
      return await store.fetchTopic({
        subscriberDID: params.subscriberDID,
        topicID: params.topicID,
        after: params.after,
        limit: params.limit,
      })
    },
    receive: ({ subscriberDID }) => pollingReceive(store, subscriberDID),
  }
}

testLogHubConformance({
  supportsInfo: true,
  label: 'createMemoryStore',
  unsupportedChain: true,
  createHub: createStoreAsLogHub,
  maxRetention: MAX_RETENTION,
  maxDepth: MAX_DEPTH,
})
