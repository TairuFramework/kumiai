import { AbortInterruption, TimeoutInterruption } from '@sozai/async'
import { describe, expect, test } from 'vitest'

import { encodeFrame, type HubFrame, type HubFrameMessageBody } from '../src/frame.js'
import { createHubTunnelTransport } from '../src/transport.js'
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

describe('createHubTunnelTransport lifecycle', () => {
  test('abort signal raises AbortInterruption and cancels subscription', async () => {
    const hub = new FakeHub()
    const sessionID = 's-abort'
    const localDID = 'did:peer:local'
    const peerDID = 'did:peer:remote'
    const topicA = 'topic:a'
    const topicB = 'topic:b'
    const controller = new AbortController()

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      signal: controller.signal,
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
        msg: 'first',
      })
      const first = await transport.read()
      expect((first.value as Msg).payload.msg).toBe('first')

      controller.abort(new Error('user cancel'))

      await expect(transport.read()).rejects.toBeInstanceOf(AbortInterruption)
      expect(hub.subscriberCount(localDID)).toBe(0)

      await expect(transport.read()).rejects.toBeInstanceOf(AbortInterruption)
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })

  test('pre-aborted signal rejects first read with AbortInterruption', async () => {
    const hub = new FakeHub()
    const sessionID = 's-pre-abort'
    const localDID = 'did:peer:local'
    const topicA = 'topic:a'
    const topicB = 'topic:b'
    const controller = new AbortController()
    controller.abort(new Error('already cancelled'))

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      signal: controller.signal,
    })

    try {
      await expect(transport.read()).rejects.toBeInstanceOf(AbortInterruption)
      expect(hub.subscriberCount(localDID)).toBe(0)
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })

  test('idle timeout raises TimeoutInterruption and tears down', async () => {
    const hub = new FakeHub()
    const sessionID = 's-idle'
    const localDID = 'did:peer:local'
    const topicA = 'topic:a'
    const topicB = 'topic:b'

    const transport = createHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      idleTimeoutMs: 50,
    })

    try {
      expect(hub.subscriberCount(localDID)).toBe(1)
      await expect(transport.read()).rejects.toBeInstanceOf(TimeoutInterruption)
      expect(hub.subscriberCount(localDID)).toBe(0)
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })

  test('inbound activity resets idle timer', async () => {
    const hub = new FakeHub()
    const sessionID = 's-idle-reset'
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
      idleTimeoutMs: 100,
    })

    try {
      await sleep(50)
      await sendInboundFrame({
        hub,
        sessionID,
        peerDID,
        localDID,
        receiveTopicID: topicA,
        seq: 0,
        msg: 'keepalive',
      })
      const result = await transport.read()
      expect((result.value as Msg).payload.msg).toBe('keepalive')

      await sleep(60)
      expect(hub.subscriberCount(localDID)).toBe(1)

      await expect(transport.read()).rejects.toBeInstanceOf(TimeoutInterruption)
      expect(hub.subscriberCount(localDID)).toBe(0)
    } finally {
      try {
        await transport.dispose()
      } catch {}
      hub.disconnect(localDID)
    }
  })
})

test('injected clock alone crosses the idle limit', async () => {
  let time = 0
  const hub = new FakeHub()
  const transport = createHubTunnelTransport<Msg, Msg>({
    hub,
    localDID: 'clock-local',
    sessionID: 'clock',
    sendTopicID: 'clock-send',
    receiveTopicID: 'clock-receive',
    idleTimeoutMs: 1000,
    monotonicNow: () => {
      const value = time
      time = 1001
      return value
    },
  })
  const read = transport.read()
  try {
    await expect(Promise.race([read, sleep(100).then(() => 'still open')])).rejects.toBeInstanceOf(
      TimeoutInterruption,
    )
  } finally {
    await transport.dispose().catch(() => {})
    hub.disconnect('clock-local')
  }
})
