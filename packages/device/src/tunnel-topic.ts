import { HubErrors, type StoredMessage } from '@kumiai/hub-protocol'
import type { HubReceiveSubscription, LogHub } from '@kumiai/hub-tunnel'
import type { Logger } from '@sozai/log'

import { DeviceErrors } from './error-registry.js'

export type TunnelTopic = { ready: Promise<void>; release(): Promise<void> }
export type OpenTunnelTopicParams = {
  hub: LogHub
  localDID: string
  topicID: string
  onMessage(message: StoredMessage): void
  onFailed(error: unknown): void
  logger?: Logger
}

export function isRefusedTopic(error: unknown): boolean {
  return HubErrors.isDirect(error, 'TOPIC_DENIED', 'RETENTION_EXCEEDED')
}

export function isFinalHubError(error: unknown): boolean {
  return isRefusedTopic(error) || HubErrors.isDirect(error, 'AUTHORIZATION_DENIED')
}

export function openTunnelTopic({
  hub,
  localDID,
  topicID,
  onMessage,
  onFailed,
  logger,
}: OpenTunnelTopicParams): TunnelTopic {
  const owner = new AbortController()
  let subscription: HubReceiveSubscription | undefined
  let closed = false
  let failed = false
  let releasing: Promise<void> | undefined
  const fail = (error: unknown) => {
    if (closed || failed) return
    failed = true
    onFailed(error)
  }
  const stopStatus = hub.events?.on('status', (status) => {
    if (
      status.type === 'subscriptionFailed' &&
      status.topicID === topicID &&
      isRefusedTopic(status.error)
    )
      fail(status.error)
  })
  const read = async (messages: HubReceiveSubscription) => {
    try {
      for await (const message of messages) {
        if (closed) return
        if (message.topicID !== topicID) continue
        try {
          onMessage(message)
        } catch (error) {
          logger?.warn('Tunnel message handling failed', { error })
        }
        void Promise.resolve(messages.ack?.(message.sequenceID)).catch((error) => {
          logger?.debug('Tunnel message acknowledgement failed', { error })
        })
      }
      fail(
        DeviceErrors.create('HUB_RECEIVE_ENDED', {
          message: 'The hub stopped delivering a tunnel topic',
        }),
      )
    } catch (error) {
      fail(error)
    }
  }
  const subscribe = async () => {
    subscription = hub.receive({ subscriberDID: localDID, topicID })
    void read(subscription)
    await hub.subscribe({ subscriberDID: localDID, topicID, ownerSignal: owner.signal })
  }
  const ready = subscribe()
  const stopReading = async () => {
    try {
      await subscription?.return?.()
    } catch (error) {
      logger?.debug('Tunnel topic receiver failed to stop', { error })
    }
  }
  const release = async () => {
    try {
      await ready.catch(() => {})
      await hub.unsubscribe?.({ subscriberDID: localDID, topicID, ownerSignal: owner.signal })
    } catch (error) {
      logger?.debug('Tunnel topic release failed', { error })
    } finally {
      owner.abort()
    }
  }
  void ready.catch(() => {})
  return {
    ready,
    release: () => {
      if (releasing == null) {
        closed = true
        stopStatus?.()
        releasing = release()
        void stopReading()
      }
      return releasing
    },
  }
}
