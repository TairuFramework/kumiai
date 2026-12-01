import type { MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'

import type { DeviceHub } from './hub-like.js'

export type SenderScopedHubViewParams = {
  /** The device-wide hub (from `createHubLike`), whose drain every lane shares. */
  hub: DeviceHub
  /** Only frames the hub authenticated as sent by this DID reach the consumer. */
  peerDID: string
  /**
   * How long a publish may wait for a hub connection before failing. Omitted, it WAITS as the
   * device hub does: right for a commit, wrong for a session someone is watching, which would
   * otherwise never settle while the hub is down.
   */
  publishTimeoutMs?: number
}

/**
 * A view over one device's hub whose drain carries one peer's frames only. A device dialing two
 * peers receives both answers on one topic, and opening the other session's frame DESTROYS its MLS
 * ratchet generation, starving that session to its idle timeout with nothing raised.
 *
 * The hub filters, not this view: a sink parks a single waiter, so filtering by calling `next()`
 * for the consumer starves the session even when it drops nothing. Unlike
 * {@link createPeerScopedHubView}, whose drain a responder shares for life, `subscribe` and
 * `unsubscribe` pass straight through.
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
    // Returned as built: the consumer must hold the sink's waiter itself. The caller's scope is
    // forwarded, since the OTHER role's frames on this peer would be destroyed just the same.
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
