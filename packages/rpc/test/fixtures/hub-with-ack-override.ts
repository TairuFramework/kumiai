import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'

import type { DurableFakeHub } from './durable-fake-hub.js'

export function hubWithAckOverride(
  instance: DurableFakeHub,
  ackOverride: (subscription: HubReceiveSubscription, sequenceID: string) => void | Promise<void>,
): LogHub {
  return {
    info: () => instance.info(),
    subscribe: ({ subscriberDID, topicID, ...options }) =>
      instance.subscribe({ subscriberDID, topicID, ...options }),
    unsubscribe: ({ subscriberDID, topicID }) => instance.unsubscribe({ subscriberDID, topicID }),
    publish: (params) => instance.publish(params),
    fetchTopic: (params) => instance.fetchTopic(params),
    receive: ({ subscriberDID }) => {
      const subscription = instance.receive({ subscriberDID })
      return {
        ...subscription,
        ack: (sequenceID: string) => ackOverride(subscription, sequenceID),
      }
    },
  }
}
