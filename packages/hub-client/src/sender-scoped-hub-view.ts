import type { MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'

import type { DeviceHub } from './hub-like.js'

export type SenderScopedHubViewParams = {
  /** The device-wide hub (from `createHubLike`), whose drain every lane shares. */
  hub: DeviceHub
  /** Only frames the hub authenticated as sent by this DID reach the consumer. */
  peerDID: string
  /**
   * How long a publish on this session may wait for a hub connection before it
   * is failed. Omitted leaves the device hub's own behaviour, which is to WAIT.
   *
   * That wait is right for the lane it was built for: a commit authored while
   * the hub is away should land when it returns, and the invite lane is built on
   * it. It is wrong here. A directed session is opened because someone pressed
   * something, and the device hub's `#ready` awaits one reconnect gate after
   * another for as long as the hub stays down — so with no hub, `syncPeer`
   * returned neither a result nor an error, and a screen awaiting it held its
   * spinner indefinitely.
   */
  publishTimeoutMs?: number
}

/**
 * A view over one device's hub whose drain carries one peer's frames only.
 *
 * A device dialing two peers at once receives both answers on the same topic —
 * its own dialer topic for the (group, epoch) — so an unfiltered drain hands
 * each session the other's frames. Opening one consumes an MLS ratchet
 * generation and DESTROYS it for the session it belonged to, which starves that
 * session to its idle timeout with nothing raised anywhere.
 *
 * The filtering is asked of the hub rather than done here: a sink parks a
 * single waiter, so a view that filtered by calling
 * `next()` on the consumer's behalf would take that slot and starve the session
 * it was meant to protect — measurably, even when it drops nothing at all. That
 * is why this is not {@link createPeerScopedHubView}, which a RESPONDER uses:
 * a responder's drain is long-lived and shared across its spawns, and it owns
 * the topic subscription for its whole life. A caller's is neither, so
 * `subscribe` and `unsubscribe` pass straight through to the session's own
 * lifecycle.
 */
export function createSenderScopedHubView({
  hub,
  peerDID,
  publishTimeoutMs,
}: SenderScopedHubViewParams): MailboxHub {
  const publish = (
    params: MailboxPublishParams,
  ): Promise<Awaited<ReturnType<DeviceHub['publish']>>> =>
    publishWithin(hub.publish(params), publishTimeoutMs, peerDID)

  const view: MailboxHub = {
    publish,
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      hub.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => hub.unsubscribe?.({ subscriberDID, topicID }),
    // Returned as the hub built it: the consumer must hold the sink's waiter
    // itself. The caller's own scope is forwarded rather than replaced — the
    // transport asks for its `receiveTopicID`, and a session that is handed the
    // frames of the OTHER role on the same peer destroys them just as surely as
    // one handed another peer's.
    receive: ({ subscriberDID, ...options }) =>
      hub.receive({ subscriberDID, ...options, senderDID: peerDID }),
    ...(hub.events != null ? { events: hub.events } : {}),
  }
  return view
}

/**
 * Fails a publish still waiting for a hub connection after `timeoutMs`. Omitted, it waits as long
 * as the hub does.
 */
export async function publishWithin<T>(
  sent: Promise<T>,
  timeoutMs: number | undefined,
  peerDID: string,
  operation: 'publish' | 'subscribe' = 'publish',
): Promise<T> {
  if (timeoutMs == null) {
    return await sent
  }
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      sent,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(
            new Error(
              `hub tunnel ${operation} to ${peerDID} did not reach a hub within ${timeoutMs}ms`,
            ),
          )
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer != null) {
      clearTimeout(timer)
    }
  }
}
