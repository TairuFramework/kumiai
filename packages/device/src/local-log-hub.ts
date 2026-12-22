import { type StoredMessage, TopicNotBoundError } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'

import type { LocalLogStore } from './storage.js'

export class LocalLogChainUnsupportedError extends Error {
  constructor() {
    super('The local log hub does not support topic chains')
    this.name = 'LocalLogChainUnsupportedError'
  }
}

async function refuseProof(proof: (() => Promise<string>) | undefined): Promise<void> {
  if (proof == null) return
  await proof()
  throw new LocalLogChainUnsupportedError()
}

export function createLocalLogHub({
  store,
  logger,
}: {
  store: LocalLogStore
  logger?: Logger
}): LogHub {
  const topicSubscribers = new Map<string, Set<string>>()
  const sinks = new Map<string, Set<(message: StoredMessage) => void>>()
  const operations = new Map<string, Promise<void>>()
  const owners = new Map<string, { signal?: AbortSignal; generation: string; detach: () => void }>()

  const serialize = (key: string, run: () => Promise<void>): Promise<void> => {
    const pending = (operations.get(key) ?? Promise.resolve()).catch(() => {}).then(run)
    operations.set(key, pending)
    const forget = (): void => {
      if (operations.get(key) === pending) operations.delete(key)
    }
    void pending.then(forget, forget)
    return pending
  }

  const deliver = (message: StoredMessage): void => {
    const subscribers = topicSubscribers.get(message.topicID)
    if (subscribers == null) {
      return
    }
    for (const subscriberDID of subscribers) {
      if (subscriberDID === message.senderDID) {
        continue
      }
      for (const push of sinks.get(subscriberDID) ?? []) {
        push(message)
      }
    }
  }

  return {
    info: async () => ({ storeID: await store.storeID() }),
    async subscribe({ subscriberDID, topicID, ...options }) {
      if (options.requireBound != null) throw new TopicNotBoundError('Local log topic is not bound')
      options.ownerSignal?.throwIfAborted()
      const key = JSON.stringify([topicID, subscriberDID])
      await serialize(key, async () => {
        options.ownerSignal?.throwIfAborted()
        await refuseProof(options.proof)
        options.ownerSignal?.throwIfAborted()
        const generation = await store.subscribe({
          subscriberDID,
          topicID,
          ...(options.retention != null ? { retention: options.retention } : {}),
        })
        owners.get(key)?.detach()
        owners.delete(key)
        topicSubscribers.get(topicID)?.delete(subscriberDID)
        if (options.ownerSignal?.aborted) {
          await store.unsubscribe({ subscriberDID, topicID, expectedGeneration: generation })
          throw options.ownerSignal.reason
        }
        const owner = {
          signal: options.ownerSignal,
          generation,
          detach: () => options.ownerSignal?.removeEventListener('abort', release),
        }
        const release = (): void => {
          owner.detach()
          if (owners.get(key) !== owner) return
          topicSubscribers.get(topicID)?.delete(subscriberDID)
          void serialize(key, async () => {
            await store.unsubscribe({ subscriberDID, topicID, expectedGeneration: generation })
            if (owners.get(key) === owner) owners.delete(key)
          }).catch((error) => {
            logger?.warn('local log subscription cleanup failed', { topicID, subscriberDID, error })
          })
        }
        owners.set(key, owner)
        options.ownerSignal?.addEventListener('abort', release, { once: true })
        let set = topicSubscribers.get(topicID)
        if (set == null) {
          set = new Set()
          topicSubscribers.set(topicID, set)
        }
        set.add(subscriberDID)
      })
    },
    async unsubscribe({ subscriberDID, topicID, ownerSignal }) {
      const key = JSON.stringify([topicID, subscriberDID])
      await serialize(key, async () => {
        const owner = owners.get(key)
        if (ownerSignal != null && owner?.signal !== ownerSignal) return
        await store.unsubscribe({
          subscriberDID,
          topicID,
          ...(owner != null ? { expectedGeneration: owner.generation } : {}),
        })
        owner?.detach()
        topicSubscribers.get(topicID)?.delete(subscriberDID)
        owners.delete(key)
      })
    },
    receive({ subscriberDID, topicID }): HubReceiveSubscription {
      const queue: Array<StoredMessage> = []
      let resolveNext: ((result: IteratorResult<StoredMessage>) => void) | undefined
      let closed = false

      const push = (message: StoredMessage): void => {
        if (closed || (topicID != null && message.topicID !== topicID)) {
          return
        }
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: message, done: false })
        } else {
          queue.push(message)
        }
      }

      let set = sinks.get(subscriberDID)
      if (set == null) {
        set = new Set()
        sinks.set(subscriberDID, set)
      }
      set.add(push)

      const remove = (): void => {
        closed = true
        sinks.get(subscriberDID)?.delete(push)
        if (resolveNext != null) {
          const resolve = resolveNext
          resolveNext = undefined
          resolve({ value: undefined, done: true })
        }
      }

      const iterator: AsyncIterator<StoredMessage> = {
        next() {
          const value = queue.shift()
          if (value != null) {
            return Promise.resolve({ value, done: false })
          }
          if (closed) {
            return Promise.resolve({ value: undefined, done: true })
          }
          return new Promise((resolve) => {
            resolveNext = resolve
          })
        },
        return() {
          remove()
          return Promise.resolve({ value: undefined, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]() {
          return iterator
        },
        return() {
          remove()
        },
      }
    },
    async publish(params) {
      await refuseProof(params.proof)
      if (params.node !== undefined || params.transition != null)
        throw new LocalLogChainUnsupportedError()
      const result = await store.publish({
        senderDID: params.senderDID,
        topicID: params.topicID,
        payload: params.payload,
        ...(params.retain != null ? { retain: params.retain } : {}),
        ...('expectedHead' in params ? { expectedHead: params.expectedHead } : {}),
        ...(params.publishID != null ? { publishID: params.publishID } : {}),
      })
      if (!result.deduped) {
        deliver({
          sequenceID: result.sequenceID,
          senderDID: params.senderDID,
          topicID: params.topicID,
          payload: params.payload,
          ...(params.retain === 'log' ? { logPosition: result.sequenceID } : {}),
        })
      }
      return { sequenceID: result.sequenceID }
    },
    async fetchTopic(params) {
      if (params.requireBound != null) throw new TopicNotBoundError('Local log topic is not bound')
      await refuseProof(params.proof)
      if (params.node !== undefined || params.bound || params.liveHead)
        throw new LocalLogChainUnsupportedError()
      return await store.fetchTopic({
        subscriberDID: params.subscriberDID,
        topicID: params.topicID,
        ...(params.after != null ? { after: params.after } : {}),
        ...(params.limit != null ? { limit: params.limit } : {}),
      })
    },
  }
}
