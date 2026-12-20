import { describe, expect, test, vi } from 'vitest'

import { createEncryptedHubTunnelTransport } from '../src/encrypted-transport.js'
import type { Encryptor } from '../src/encryptor.js'
import { decodeEnvelope } from '../src/envelope.js'
import { FakeHub, type FakeHubPublishParams } from './fixtures/fake-hub.js'

const identityEncryptor: Encryptor = {
  encrypt: async (plaintext) => plaintext,
  decrypt: async (ciphertext) => ciphertext,
}

type Msg = { header: Record<string, unknown>; payload: { typ: string; [k: string]: unknown } }

describe('createEncryptedHubTunnelTransport', () => {
  test('round-trips a message via two encrypted tunnels over FakeHub', async () => {
    const hub = new FakeHub()
    const sessionID = 'session-1'
    const groupID = 'group-1'
    const aDID = 'did:peer:a'
    const bDID = 'did:peer:b'
    const topicA = 'topic:a'
    const topicB = 'topic:b'

    const sentEnvelopes: Array<Uint8Array> = []
    const observedHub = {
      publish: hub.publish.bind(hub),
      subscribe: hub.subscribe.bind(hub),
      receive: hub.receive.bind(hub),
      events: hub.events,
    }
    const recordingHub = {
      publish: async (params: FakeHubPublishParams) => {
        sentEnvelopes.push(params.payload)
        return await observedHub.publish(params)
      },
      subscribe: observedHub.subscribe,
      receive: observedHub.receive,
      events: observedHub.events,
    }

    const aTransport = createEncryptedHubTunnelTransport<Msg, Msg>({
      hub: recordingHub,
      sessionID,
      localDID: aDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      encryptor: identityEncryptor,
      groupID,
    })
    const bTransport = createEncryptedHubTunnelTransport<Msg, Msg>({
      hub: recordingHub,
      sessionID,
      localDID: bDID,
      sendTopicID: topicA,
      receiveTopicID: topicB,
      encryptor: identityEncryptor,
      groupID,
    })

    try {
      const message: Msg = { header: {}, payload: { typ: 'test', hello: 'world' } }
      await aTransport.write(message)

      const received = await bTransport.read()
      expect(received.value).toEqual(message)

      expect(sentEnvelopes.length).toBe(1)
      const envelope = decodeEnvelope(sentEnvelopes[0] as Uint8Array)
      expect(envelope.v).toBe(1)
      expect(envelope.groupID).toBe(groupID)
      expect(typeof envelope.ciphertext).toBe('string')
      expect(envelope.ciphertext.length).toBeGreaterThan(0)
    } finally {
      try {
        await aTransport.dispose()
      } catch {}
      try {
        await bTransport.dispose()
      } catch {}
      hub.disconnect(aDID)
      hub.disconnect(bDID)
    }
  })

  test('drops frames whose envelope fails to decode without tearing down the session', async () => {
    const hub = new FakeHub()
    const sessionID = 'session-2'
    const groupID = 'group-2'
    const aDID = 'did:peer:a2'
    const bDID = 'did:peer:b2'
    const topicA = 'topic:a2'
    const topicB = 'topic:b2'

    const aTransport = createEncryptedHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID: aDID,
      sendTopicID: topicB,
      receiveTopicID: topicA,
      encryptor: identityEncryptor,
      groupID,
    })
    const bTransport = createEncryptedHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID,
      localDID: bDID,
      sendTopicID: topicA,
      receiveTopicID: topicB,
      encryptor: identityEncryptor,
      groupID,
    })

    try {
      hub.subscribe({ subscriberDID: bDID, topicID: topicA })
      await hub.publish({
        senderDID: aDID,
        topicID: topicA,
        payload: new TextEncoder().encode('not-an-envelope'),
      })

      const message: Msg = { header: {}, payload: { typ: 'test', ok: 1 } }
      await aTransport.write(message)
      const received = await bTransport.read()
      expect(received.value).toEqual(message)
    } finally {
      try {
        await aTransport.dispose()
      } catch {}
      try {
        await bTransport.dispose()
      } catch {}
      hub.disconnect(aDID)
      hub.disconnect(bDID)
    }
  })
})

test('publishing lifetime cancels an encrypted session-end retry', async () => {
  vi.useFakeTimers()
  try {
    const owner = new AbortController()
    const hub = Object.assign(new FakeHub(), { publishSignal: owner.signal })
    const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
    const transport = createEncryptedHubTunnelTransport<Msg, Msg>({
      hub,
      sessionID: 'session',
      localDID: 'did:peer:a',
      sendTopicID: 'out',
      receiveTopicID: 'in',
      encryptor: identityEncryptor,
      groupID: 'group',
    })
    await transport.dispose()
    await vi.advanceTimersByTimeAsync(0)
    expect(hub.events.listenerCount('status')).toBe(1)
    owner.abort()
    hub.simulateConnected()
    await vi.advanceTimersByTimeAsync(0)
    expect(publish).toHaveBeenCalledTimes(1)
    expect(hub.events.listenerCount('status')).toBe(0)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    vi.useRealTimers()
  }
})
