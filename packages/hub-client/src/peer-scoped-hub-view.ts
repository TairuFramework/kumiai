import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'

export type PeerScopedHubViewParams = {
  /** The device-wide hub (from `createHubLike`) whose drain is shared. */
  hub: MailboxHub
  /** Only frames the hub authenticated as sent by this DID are surfaced. */
  peerDID: string
}

/** Filter hub-attested senders before decryption. MLS remains the authorisation boundary. */
export function createPeerScopedHubView({ hub, peerDID }: PeerScopedHubViewParams): MailboxHub & {
  isAcknowledged(sequenceID: string): boolean
} {
  // A reconnect can replay an acknowledged ciphertext after MLS has consumed it.
  // Keep recent hub IDs across session respawns so replay never reaches decrypt.
  const acknowledged = new Set<string>()
  const maxAcknowledged = 4096
  const rememberAcknowledged = (sequenceID: string): void => {
    acknowledged.add(sequenceID)
    if (acknowledged.size > maxAcknowledged) {
      acknowledged.delete(acknowledged.values().next().value as string)
    }
  }
  // Match on the canonical form so a peer:4 sender attested by its long form
  // (an embed-long-form hub client) still routes to its short-form roster entry.
  const scopedDID = normalizeDID(peerDID)

  const view: MailboxHub = {
    publish: (params: MailboxPublishParams) => hub.publish(params),

    subscribe: (params) => hub.subscribe(params),

    unsubscribe: (): void => {},

    receive: ({ subscriberDID, ...options }): HubReceiveSubscription => {
      // Forwarded, not dropped: the transport asks for its own `receiveTopicID`,
      // and a responder handed the frames of the DIALING role on this same peer
      // opens them — consuming the ratchet generation the dialer's own session
      // was waiting on. Sender scope alone cannot tell those two apart.
      const inner = hub.receive({ subscriberDID, ...options })
      const innerIterator = inner[Symbol.asyncIterator]()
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
                } catch {
                  // The replay is already handled locally.
                }
                continue
              }
              return result
            }
          }
        },
        return: (): Promise<IteratorResult<StoredMessage>> => {
          void innerIterator.return?.()
          return Promise.resolve({ value: undefined, done: true })
        },
      }
      return {
        [Symbol.asyncIterator]: () => iterator,
        return: () => {
          inner.return?.()
        },
        // Forwarded, never synthesized: a frame this view filtered out belongs to
        // another peer's responder, and acking it here would tell the hub it was
        // handled by a subscriber that never saw it.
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
    ...(hub.events != null ? { events: hub.events } : {}),
  }

  return { ...view, isAcknowledged: (sequenceID) => acknowledged.has(sequenceID) }
}
