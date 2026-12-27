import {
  type ConformanceLogHub,
  type ConformanceMailboxHubReceiveParams,
  type ConformanceReceiveSubscription,
  testHubChainConformance,
  testHubStoreConformance,
  testLogHubConformance,
} from '@kumiai/hub-conformance'
import type { HubStore, StoredMessage } from '@kumiai/hub-protocol'
import { TopicNotBoundError } from '@kumiai/hub-protocol'
import { afterEach, beforeEach, describe, vi } from 'vitest'

import { createHubStoreDefinition, getHubStore, type HubStoreOptions } from '../src/index.js'
import { type Backend, backends } from './databases.js'

const MAX_RETENTION = 30 * 24 * 60 * 60
const MAX_DEPTH = 16
const MAX_KEYPACKAGES = 3
const MAX_SUBSCRIPTIONS = 4

const RECEIVE_POLL_MS = 5
const RECEIVE_FETCH_LIMIT = 50

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

async function storeFor(backend: Backend, options: HubStoreOptions): Promise<HubStore> {
  const db = await backend.open()
  db.register(createHubStoreDefinition({ defaultRetention: 0, ...options }))
  return await getHubStore(db)
}

function logHubOver(store: HubStore): ConformanceLogHub {
  let tail: Promise<unknown> = Promise.resolve()
  function chain<Result>(operation: () => Promise<Result>): Promise<Result> {
    const next = tail.then(operation, operation)
    tail = next.catch(() => {})
    return next
  }

  function receive({
    subscriberDID,
  }: ConformanceMailboxHubReceiveParams): ConformanceReceiveSubscription {
    let stopped = false
    let after: string | undefined
    const buffered: Array<StoredMessage> = []
    const iterator: AsyncIterator<StoredMessage> = {
      async next() {
        while (!stopped) {
          const message = buffered.shift()
          if (message != null) return { value: message, done: false }
          const result = await store.fetch({
            recipientDID: subscriberDID,
            after,
            limit: RECEIVE_FETCH_LIMIT,
          })
          if (result.messages.length > 0) {
            buffered.push(...result.messages)
            after = result.cursor ?? after
            continue
          }
          await sleep(RECEIVE_POLL_MS)
        }
        return { value: undefined, done: true }
      },
    }
    return {
      [Symbol.asyncIterator]: () => iterator,
      return: () => {
        stopped = true
      },
      ack: (sequenceID) => store.ack({ recipientDID: subscriberDID, sequenceIDs: [sequenceID] }),
    }
  }

  return {
    info: async () => ({ storeID: await store.storeID() }),
    subscribe: async ({ subscriberDID, topicID, ...options }) => {
      options.ownerSignal?.throwIfAborted()
      if (options.requireBound !== undefined)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (options.proof != null) {
        await options.proof()
        throw new Error('Store adapter does not support chain proofs')
      }
      await chain(() => store.subscribe({ subscriberDID, topicID, retention: options?.retention }))
    },
    unsubscribe: async ({ subscriberDID, topicID }) => {
      await chain(() => store.unsubscribe({ subscriberDID, topicID }))
    },
    receive,
    publish: (publishParams) => {
      return chain(async () => {
        if (publishParams.proof != null) await publishParams.proof()
        if (
          publishParams.node !== undefined ||
          publishParams.proof != null ||
          publishParams.transition != null
        )
          throw new Error('Store adapter does not support chain publishes')
        return await store.publish(publishParams)
      })
    },
    fetchTopic: (fetchParams) => {
      return chain(async () => {
        if (fetchParams.requireBound !== undefined)
          throw new TopicNotBoundError('Topic is not bound to the expected chain')
        if (fetchParams.proof != null) await fetchParams.proof()
        if (
          fetchParams.node !== undefined ||
          fetchParams.proof != null ||
          fetchParams.liveHead === true ||
          fetchParams.bound === true
        )
          throw new Error('Store adapter does not support chain fetches')
        return await store.fetchTopic({
          subscriberDID: fetchParams.subscriberDID,
          topicID: fetchParams.topicID,
          after: fetchParams.after,
          limit: fetchParams.limit,
        })
      })
    },
  }
}

beforeEach(() => vi.useFakeTimers({ toFake: ['Date'] }))
afterEach(() => vi.useRealTimers())

describe.each(backends({ reuseSchema: true }))('$name', (backend) => {
  afterEach(async () => {
    await backend.cleanup()
  })

  testHubChainConformance({ createStore: (options) => storeFor(backend, options ?? {}) })

  testHubStoreConformance({
    setTime: (milliseconds) => vi.setSystemTime(milliseconds),
    createStore: () => {
      return storeFor(backend, {
        maxRetention: MAX_RETENTION,
        maxDepth: MAX_DEPTH,
        maxKeyPackagesPerDID: MAX_KEYPACKAGES,
        maxSubscriptionsPerDID: MAX_SUBSCRIPTIONS,
      })
    },
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
    maxKeyPackagesPerDID: MAX_KEYPACKAGES,
    maxSubscriptionsPerDID: MAX_SUBSCRIPTIONS,
  })

  testLogHubConformance({
    supportsInfo: true,
    label: backend.name,
    unsupportedChain: true,
    createHub: async (limits) => logHubOver(await storeFor(backend, limits)),
    maxRetention: MAX_RETENTION,
    maxDepth: MAX_DEPTH,
  })
})
