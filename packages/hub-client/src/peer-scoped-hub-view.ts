import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'

export type PeerScopedHubViewParams = {
  hub: MailboxHub
  peerDID: string
  hubStoreID?: string
}

export function createPeerScopedHubView({
  hub,
  peerDID,
  hubStoreID,
}: PeerScopedHubViewParams): MailboxHub & {
  isAcknowledged(sequenceID: string): boolean
} {
  if (hubStoreID != null && hub.connectionGate?.expectedStoreID !== hubStoreID) {
    throw new Error('Hub view store expectation conflicts with the connection gate')
  }
  const armed = new Set<string>()
  const acknowledged = new Set<string>()
  const maxAcknowledged = 4096
  const rememberAcknowledged = (sequenceID: string): void => {
    acknowledged.add(sequenceID)
    if (acknowledged.size > maxAcknowledged) {
      acknowledged.delete(acknowledged.values().next().value as string)
    }
  }
  const scopedDID = normalizeDID(peerDID)

  const view: MailboxHub = {
    connectionGate: hub.connectionGate,
    ...(hub.info == null ? {} : { info: hub.info.bind(hub) }),
    publish: (params: MailboxPublishParams) => hub.publish(params),
    subscribe: async ({ subscriberDID, topicID, ...options }): Promise<void> => {
      options.ownerSignal?.throwIfAborted()
      if (options.ownerSignal != null) {
        await hub.subscribe({ subscriberDID, topicID, ...options })
        return
      }
      if (armed.has(topicID)) {
        return
      }
      armed.add(topicID)
      try {
        await hub.subscribe({ subscriberDID, topicID, ...options })
      } catch (error) {
        armed.delete(topicID)
        throw error
      }
    },
    unsubscribe: (params) => {
      if (params.ownerSignal != null) return hub.unsubscribe?.(params)
    },
    receive: ({ subscriberDID, ...options }): HubReceiveSubscription => {
      const inner = hub.receive({ subscriberDID, ...options })
      const innerIterator = inner[Symbol.asyncIterator]()
      let closed = false
      const close = (closeInner: () => unknown): void => {
        if (closed) return
        closed = true
        try {
          void Promise.resolve(closeInner()).catch(() => {})
        } catch {}
      }
      const iterator: AsyncIterator<StoredMessage> = {
        next: async (): Promise<IteratorResult<StoredMessage>> => {
          while (true) {
            const result = await innerIterator.next()
            if (result.done === true) {
              return { value: undefined, done: true }
            }
            if (normalizeDID(result.value.senderDID) === scopedDID) {
              if (acknowledged.has(result.value.sequenceID)) {
                try {
                  void Promise.resolve(inner.ack?.(result.value.sequenceID)).catch(() => {})
                } catch {}
                continue
              }
              return result
            }
          }
        },
        return: (): Promise<IteratorResult<StoredMessage>> => {
          close(() => (innerIterator.return != null ? innerIterator.return() : inner.return?.()))
          return Promise.resolve({ value: undefined, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        return: () => {
          close(() => (inner.return != null ? inner.return() : innerIterator.return?.()))
        },
        ...(inner.ack != null
          ? {
              ack: (sequenceID: string) => {
                rememberAcknowledged(sequenceID)
                return inner.ack?.(sequenceID)
              },
            }
          : {}),
      }
    },
    publishSignal: hub.publishSignal,
    ...(hub.events != null ? { events: hub.events } : {}),
  }

  return { ...view, isAcknowledged: (sequenceID) => acknowledged.has(sequenceID) }
}
