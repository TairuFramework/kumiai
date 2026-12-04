export type BroadcastBusPublishParams = {
  topicID: string
  payload: Uint8Array
}

export type BroadcastBusSubscribeParams = {
  topicID: string
  onMessage: (payload: Uint8Array, ack?: () => void) => void
}

export type BroadcastBus = {
  publish(params: BroadcastBusPublishParams): void | Promise<void>
  subscribe(params: BroadcastBusSubscribeParams): () => void
}

export function createMemoryBus(): BroadcastBus {
  const topics = new Map<string, Set<(payload: Uint8Array) => void>>()
  return {
    publish({ topicID, payload }) {
      const subscribers = topics.get(topicID)
      if (subscribers == null) {
        return
      }
      for (const onMessage of [...subscribers]) {
        onMessage(payload)
      }
    },
    subscribe({ topicID, onMessage }) {
      let subscribers = topics.get(topicID)
      if (subscribers == null) {
        subscribers = new Set()
        topics.set(topicID, subscribers)
      }
      subscribers.add(onMessage)
      return () => {
        subscribers?.delete(onMessage)
        if (subscribers?.size === 0) {
          topics.delete(topicID)
        }
      }
    },
  }
}
