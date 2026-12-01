import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'

export type PeerScopedHubViewParams = {
  /** The device-wide hub (from `createHubLike`) whose drain is shared. */
  hub: MailboxHub
  /** Only frames the hub authenticated as sent by this DID are surfaced. */
  peerDID: string
}

/**
 * A view over one device's hub that surfaces only the frames one peer sent. Every responder on a
 * device receives on the same topic, so the shared drain hands each of them every peer's frames.
 *
 * **Filter before decrypting.** MLS consumes a per-sender ratchet generation on open, so a
 * responder that opens another peer's frame DESTROYS it and that peer's request vanishes with no
 * error. Build this view over the device hub and hand the VIEW to the encrypting transport, never
 * the other way around.
 *
 * `senderDID` is the hub's attestation, not an MLS identity. That is enough: the filter routes, MLS
 * still authorizes, and a hub could only hide frames it can already drop.
 *
 * **`unsubscribe` is dropped.** The responder topic belongs to the (group, epoch) and every
 * listener on the device shares it, so a departing transport must not take it away. Releasing it
 * is the group peer owner's job; `subscribe` is issued once per topic and held for the view's life.
 */
export function createPeerScopedHubView({ hub, peerDID }: PeerScopedHubViewParams): MailboxHub & {
  isAcknowledged(sequenceID: string): boolean
} {
  const armed = new Set<string>()
  // A reconnect can replay an acknowledged ciphertext MLS already consumed. Remembered across
  // session respawns so a replay never reaches decrypt.
  const acknowledged = new Set<string>()
  const maxAcknowledged = 4096
  const rememberAcknowledged = (sequenceID: string): void => {
    acknowledged.add(sequenceID)
    if (acknowledged.size > maxAcknowledged) {
      acknowledged.delete(acknowledged.values().next().value as string)
    }
  }
  // Canonical form: a peer:4 sender attested by its long form must match its short-form roster
  // entry, or its request vanishes with no error.
  const scopedDID = normalizeDID(peerDID)

  const view: MailboxHub = {
    publish: (params: MailboxPublishParams) => hub.publish(params),

    subscribe: async ({ subscriberDID, topicID, ...options }): Promise<void> => {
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

    unsubscribe: (): void => {},

    receive: ({ subscriberDID, ...options }): HubReceiveSubscription => {
      // Options forwarded: sender scope alone cannot keep the DIALING role's frames on this peer
      // from a responder, which would consume the dialer's ratchet generation.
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
        // Forwarded, never synthesized: acking a filtered-out frame would tell the hub another
        // peer's responder handled it.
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
