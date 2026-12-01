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
 * A view over one device's hub that surfaces only the frames one peer sent.
 *
 * Every tunnel responder on a device receives on the same topic — this device's
 * responder topic for the epoch, shared by its listeners for every co-member —
 * so the shared drain hands each of them every peer's frames. Two hazards
 * follow.
 *
 * **The filter has to run before the frames are decrypted.** MLS consumes a
 * per-sender ratchet generation on open, so a responder that opens a frame
 * addressed to a different peer has DESTROYED it: the responder it belonged to
 * can never open it, and that peer's request vanishes with no error raised
 * anywhere. Filtering already-decrypted frames leaves the defect untouched.
 * Build this view over the device hub and hand the VIEW to the encrypting
 * transport — never the other way around.
 *
 * `senderDID` is the hub's attestation, taken from the signed publisher, not an
 * MLS-authenticated identity. That is enough: the filter routes, MLS still
 * authorizes, and a hostile hub could only hide frames it can already drop.
 *
 * Both sides are normalized before the match: a `did:peer:4` publisher whose hub
 * client embeds the long form is attested by its long form, while `peerDID` is
 * the roster's short form — a raw `===` would drop every such frame, and its
 * request would vanish with no error (the exact failure this filter is meant to
 * prevent for the OTHER peer's frames).
 *
 * **`unsubscribe` is dropped.** The responder topic belongs to the (group,
 * epoch), not to a session: every listener on the device shares it, one per
 * co-member, and each respawns independently — so a departing transport must not
 * take it away from them. Releasing it belongs to whoever owns the group's peer.
 * `subscribe` is
 * therefore issued once per topic and held for the life of the view.
 */
export function createPeerScopedHubView({ hub, peerDID }: PeerScopedHubViewParams): MailboxHub & {
  isAcknowledged(sequenceID: string): boolean
} {
  const armed = new Set<string>()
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
