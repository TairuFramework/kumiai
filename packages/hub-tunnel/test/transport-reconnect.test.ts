import { RetentionExceededError, TopicDeniedError } from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

import { HubReconnectingError } from '../src/errors.js'
import { encodeFrame, type HubFrame, type HubFrameMessageBody } from '../src/frame.js'
import {
  createHubTunnelTransport,
  type HubReceiveSubscription,
  type MailboxHub,
} from '../src/transport.js'
import { FakeHub } from './fixtures/fake-hub.js'

type Msg = HubFrameMessageBody

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

type SendInboundFrameParams = {
  hub: FakeHub
  sessionID: string
  peerDID: string
  localDID: string
  receiveTopicID: string
  seq: number
  msg: string
}

const sendInboundFrame = async ({
  hub,
  sessionID,
  peerDID,
  localDID,
  receiveTopicID,
  seq,
  msg,
}: SendInboundFrameParams): Promise<void> => {
  const frame: HubFrame = {
    v: 1,
    sessionID,
    kind: 'message',
    seq,
    body: { header: {}, payload: { typ: 'test', msg } },
  }
  hub.subscribe({ subscriberDID: localDID, topicID: receiveTopicID })
  await hub.publish({
    senderDID: peerDID,
    topicID: receiveTopicID,
    payload: encodeFrame(frame),
  })
}

describe('createHubTunnelTransport reconnect', () => {
  test('reconnect timeout fires HubReconnectingError and tears down', async () => {
    const hub = new FakeHub()
    const sessionID = 's-reconnect'
    const localDID = 'did:peer:local'
    const peerDID = 'did:peer:remote'
    const topicA = 'topic:a'
    const topicB = 'topic:b'

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      reconnectTimeoutMs: 50,
    })

    try {
      expect(hub.subscriberCount(localDID)).toBe(1)

      await sendInboundFrame({
        hub,
        sessionID,
        peerDID,
        localDID,
        receiveTopicID: topicA,
        seq: 0,
        msg: 'hello',
      })
      const first = await transport.read()
      expect((first.value as Msg).payload.msg).toBe('hello')

      hub.simulateReconnecting()

      await expect(transport.read()).rejects.toBeInstanceOf(HubReconnectingError)
      expect(hub.subscriberCount(localDID)).toBe(0)
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })

  test('connected event clears pending reconnect timer', async () => {
    const hub = new FakeHub()
    const sessionID = 's-reconnect-cleared'
    const localDID = 'did:peer:local'
    const peerDID = 'did:peer:remote'
    const topicA = 'topic:a'
    const topicB = 'topic:b'

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      reconnectTimeoutMs: 200,
    })

    try {
      hub.simulateReconnecting()
      await sleep(50)
      hub.simulateConnected()
      await sleep(250)

      expect(hub.subscriberCount(localDID)).toBe(1)

      await sendInboundFrame({
        hub,
        sessionID,
        peerDID,
        localDID,
        receiveTopicID: topicA,
        seq: 0,
        msg: 'after-reconnect',
      })
      const result = await transport.read()
      expect((result.value as Msg).payload.msg).toBe('after-reconnect')
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })

  test('hub without events ignores reconnectTimeoutMs gracefully', async () => {
    const fakeHub = new FakeHub()
    const sessionID = 's-no-events'
    const localDID = 'did:peer:local'
    const peerDID = 'did:peer:remote'
    const topicA = 'topic:a'
    const topicB = 'topic:b'

    const hubWithoutEvents: MailboxHub = {
      publish: (params) => fakeHub.publish(params),
      subscribe: ({ subscriberDID, topicID }) => fakeHub.subscribe({ subscriberDID, topicID }),
      receive: ({ subscriberDID }): HubReceiveSubscription => fakeHub.receive({ subscriberDID }),
    }

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub: hubWithoutEvents,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      reconnectTimeoutMs: 50,
    })

    try {
      await sleep(100)
      expect(fakeHub.subscriberCount(localDID)).toBe(1)

      await sendInboundFrame({
        hub: fakeHub,
        sessionID,
        peerDID,
        localDID,
        receiveTopicID: topicA,
        seq: 0,
        msg: 'still-alive',
      })
      const result = await transport.read()
      expect((result.value as Msg).payload.msg).toBe('still-alive')
    } finally {
      try {
        await transport.dispose()
      } catch {}
      fakeHub.disconnect(localDID)
    }
  })

  test.each([
    ['denies', new TopicDeniedError('topic denied')],
    ['refuses the retention of', new RetentionExceededError('retention exceeded')],
  ])('fails when the hub %s its receive topic after a reconnect', async (_label, error) => {
    const hub = new FakeHub()
    const localDID = 'did:peer:local'
    const receiveTopicID = 'topic:a'
    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID: 's-refused',
      localDID,
      sendTopicID: 'topic:b',
      receiveTopicID,
      reconnectTimeoutMs: 60_000,
    })

    try {
      const reading = transport.read()
      hub.simulateReconnecting()
      hub.simulateSubscriptionFailed({ topicID: receiveTopicID, error })
      hub.simulateConnected()

      await expect(reading).rejects.toBe(error)
      expect(hub.subscriberCount(localDID)).toBe(0)
    } finally {
      await transport.dispose().catch(() => {})
      hub.disconnect(localDID)
    }
  })

  test.each([
    ['another topic', 'topic:other', new TopicDeniedError('topic denied')],
    ['a failure that the hub client retries', 'topic:a', new Error('hub did not answer')],
  ])('keeps reading after %s', async (_label, topicID, error) => {
    const hub = new FakeHub()
    const sessionID = 's-kept'
    const localDID = 'did:peer:local'
    const receiveTopicID = 'topic:a'
    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: 'topic:b',
      receiveTopicID,
      reconnectTimeoutMs: 60_000,
    })

    try {
      hub.simulateReconnecting()
      hub.simulateSubscriptionFailed({ topicID, error })
      hub.simulateConnected()

      await sendInboundFrame({
        hub,
        sessionID,
        peerDID: 'did:peer:remote',
        localDID,
        receiveTopicID,
        seq: 0,
        msg: 'still-alive',
      })
      const result = await transport.read()
      expect((result.value as Msg).payload.msg).toBe('still-alive')
    } finally {
      await transport.dispose().catch(() => {})
      hub.disconnect(localDID)
    }
  })
})
