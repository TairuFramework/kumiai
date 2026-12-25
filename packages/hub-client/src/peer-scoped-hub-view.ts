import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type {
  HubReceiveSubscription,
  MailboxHub,
  MailboxHubEvents,
  MailboxPublishParams,
} from '@kumiai/hub-tunnel'

import { isPermanentSubscribeFailure } from './hub-errors.js'

export type PeerScopedHubViewParams = {
  hub: MailboxHub
  peerDID: string
  hubStoreID?: string
}

const refusalsByHub = new WeakMap<MailboxHubEvents, Map<string, number>>()

function watchRefusals(events: MailboxHubEvents): Map<string, number> {
  const watched = refusalsByHub.get(events)
  if (watched != null) return watched
  const refusals = new Map<string, number>()
  refusalsByHub.set(events, refusals)
  events.on('status', (event) => {
    if (event.type === 'subscriptionFailed' && isPermanentSubscribeFailure(event.error))
      refusals.set(event.topicID, (refusals.get(event.topicID) ?? 0) + 1)
  })
  return refusals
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
  const refusals = hub.events == null ? undefined : watchRefusals(hub.events)
  const armed = new Map<string, number>()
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
      const refused = refusals?.get(topicID) ?? 0
      if (armed.get(topicID) === refused) {
        return
      }
      armed.set(topicID, refused)
      try {
        await hub.subscribe({ subscriberDID, topicID, ...options })
      } catch (error) {
        if (armed.get(topicID) === refused) armed.delete(topicID)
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
      const close = (): void => {
        if (closed) return
        closed = true
        try {
          const closing = inner.return != null ? inner.return() : innerIterator.return?.()
          void Promise.resolve(closing).catch(() => {})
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
          close()
          return Promise.resolve({ value: undefined, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        return: close,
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
