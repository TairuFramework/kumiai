import type { MailboxHub, MailboxPublishParams } from '@kumiai/hub-tunnel'
import { raceSignal, ScheduledTimeout } from '@sozai/async'

import type { DeviceHub } from './hub-like.js'

export type SenderScopedHubViewParams = {
  hub: DeviceHub
  peerDID: string
  hubStoreID?: string
  publishTimeoutMs?: number
}

export function createSenderScopedHubView({
  hub,
  peerDID,
  publishTimeoutMs,
  hubStoreID,
}: SenderScopedHubViewParams): MailboxHub {
  if (hubStoreID != null && hub.connectionGate?.expectedStoreID !== hubStoreID) {
    throw new Error('Hub view store expectation conflicts with the connection gate')
  }
  const publish = (
    params: MailboxPublishParams,
  ): Promise<Awaited<ReturnType<DeviceHub['publish']>>> =>
    publishWithin({ sent: hub.publish(params), timeoutMs: publishTimeoutMs, peerDID })

  const view: MailboxHub = {
    connectionGate: hub.connectionGate,
    ...(hub.info == null ? {} : { info: hub.info.bind(hub) }),
    publish,
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      hub.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => hub.unsubscribe?.({ subscriberDID, topicID }),
    receive: ({ subscriberDID, ...options }) =>
      hub.receive({ subscriberDID, ...options, senderDID: peerDID }),
    ...(hub.events != null ? { events: hub.events } : {}),
  }
  return view
}

export type PublishWithinParams<T> = {
  sent: Promise<T>
  timeoutMs: number | undefined
  peerDID: string
  operation?: 'publish' | 'subscribe'
}

export async function publishWithin<T>({
  sent,
  timeoutMs,
  peerDID,
  operation = 'publish',
}: PublishWithinParams<T>): Promise<T> {
  if (timeoutMs == null) {
    return await sent
  }
  const timeout = ScheduledTimeout.in(timeoutMs, {
    message: `hub tunnel ${operation} to ${peerDID} did not reach a hub within ${timeoutMs}ms`,
  })
  try {
    return await raceSignal(sent, timeout.signal)
  } finally {
    timeout.cancel()
  }
}
