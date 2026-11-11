import { randomIdentity } from '@kokuin/token'
import { NotSubscribedError } from '@kumiai/hub-protocol'
import { afterEach, describe, expect, test } from 'vitest'

import { fixtureTopic } from './fixture-topic.js'
import { type HttpHub, startHttpHub } from './fixtures/http-hub.js'

const running: Array<HttpHub> = []
afterEach(async () => {
  await Promise.all(running.splice(0).map((hub) => hub.dispose()))
})

async function start(): Promise<HttpHub> {
  const hub = await startHttpHub()
  running.push(hub)
  return hub
}

describe('HTTP LogHub with an injected server DID', () => {
  test('publish, fetch and push delivery cross HTTP with an injected server DID', async () => {
    const hub = await start()
    const aliceID = randomIdentity()
    const bobID = randomIdentity()
    const alice = hub.connect(aliceID)
    const bob = hub.connect(bobID)
    const topicID = fixtureTopic('http-smoke')
    const payload = new Uint8Array([0, 255, 128])
    const subscription = bob.receive({ subscriberDID: bobID.id })
    const pushed = subscription[Symbol.asyncIterator]().next()
    await bob.subscribe({ subscriberDID: bobID.id, topicID })
    const published = await alice.publish({
      senderDID: aliceID.id,
      topicID,
      payload,
      retain: 'log',
    })

    await expect(pushed).resolves.toMatchObject({
      done: false,
      value: { senderDID: aliceID.id, topicID, payload, logPosition: published.sequenceID },
    })
    await expect(bob.fetchTopic({ subscriberDID: bobID.id, topicID })).resolves.toMatchObject({
      messages: [{ sequenceID: published.sequenceID, senderDID: aliceID.id, topicID, payload }],
      head: published.sequenceID,
      oldest: published.sequenceID,
      gap: false,
    })
    subscription.return?.()
  })

  test('wrong injected server DID fails closed', async () => {
    const hub = await start()
    const identity = randomIdentity()
    const wrong = hub.connect(identity, { serverID: randomIdentity().id })
    const topicID = fixtureTopic('wrong-server-did')
    const payload = new Uint8Array([255])
    await expect(
      wrong.publish({ senderDID: identity.id, topicID, payload, retain: 'log' }),
      'publish must reject a mismatched server DID',
    ).rejects.toThrow()
    await expect(
      wrong.subscribe({ subscriberDID: identity.id, topicID }),
      'subscribe must reject a mismatched server DID',
    ).rejects.toThrow()
    await expect(
      wrong.fetchTopic({ subscriberDID: identity.id, topicID }),
      'fetchTopic must reject a mismatched server DID',
    ).rejects.toThrow()
    const subscription = wrong.receive({ subscriberDID: identity.id })
    await expect(
      subscription[Symbol.asyncIterator]().next(),
      'the first receive read must reject a mismatched server DID',
    ).rejects.toThrow()
    subscription.return?.()
    await wrong.disconnect()

    const correct = hub.connect(identity)
    await expect(
      correct.fetchTopic({ subscriberDID: identity.id, topicID }),
      'the rejected subscribe must leave no subscription',
    ).rejects.toBeInstanceOf(NotSubscribedError)
    await correct.subscribe({ subscriberDID: identity.id, topicID })
    await expect(correct.fetchTopic({ subscriberDID: identity.id, topicID })).resolves.toEqual({
      messages: [],
      head: null,
      oldest: null,
      gap: false,
    })
  })

  test('publishID retry over HTTP returns the original sequenceID', async () => {
    const hub = await start()
    const identity = randomIdentity()
    const connection = hub.connect(identity)
    const topicID = fixtureTopic('http-publish-retry')
    await connection.subscribe({ subscriberDID: identity.id, topicID })
    const params = {
      senderDID: identity.id,
      topicID,
      payload: new Uint8Array([0, 255, 128]),
      retain: 'log' as const,
      publishID: 'http-publish-retry',
    }
    const first = await connection.client.publish(params)
    const retry = await connection.client.publish(params)
    expect(retry.sequenceID).toBe(first.sequenceID)
    expect(first).toEqual({ sequenceID: first.sequenceID })
    expect(retry).toEqual({ sequenceID: first.sequenceID })
    expect(retry).not.toHaveProperty('deduped')
    const fetched = await connection.fetchTopic({ subscriberDID: identity.id, topicID })
    expect(fetched.messages.map((message) => message.sequenceID)).toEqual([first.sequenceID])
  })

  test('restart keeps log entries and accepts reconnecting clients', async () => {
    const hub = await start()
    const identity = randomIdentity()
    const connection = hub.connect(identity)
    const topicID = fixtureTopic('http-restart')
    await connection.subscribe({ subscriberDID: identity.id, topicID })
    const payload = new Uint8Array([0, 255, 128])
    const published = await connection.publish({
      senderDID: identity.id,
      topicID,
      payload,
      retain: 'log',
    })
    const { url, serverDID } = hub
    await hub.restart()
    expect(hub.url).toBe(url)
    expect(hub.serverDID).toBe(serverDID)
    await expect(
      connection.fetchTopic({ subscriberDID: identity.id, topicID }),
      'stopping the server must not dispose the client',
    ).resolves.toMatchObject({ head: published.sequenceID })
    const reconnected = hub.connect(identity)
    await expect(
      reconnected.fetchTopic({ subscriberDID: identity.id, topicID }),
    ).resolves.toMatchObject({
      messages: [{ sequenceID: published.sequenceID, payload }],
      head: published.sequenceID,
    })
    await expect(
      reconnected.publish({ senderDID: identity.id, topicID, payload, retain: 'log' }),
    ).resolves.toHaveProperty('sequenceID')
    await hub.stop()
    await expect(reconnected.fetchTopic({ subscriberDID: identity.id, topicID })).rejects.toThrow()
  })
})
