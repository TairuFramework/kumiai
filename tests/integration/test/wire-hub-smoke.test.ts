import { randomIdentity } from '@kokuin/token'
import { describe, expect, test } from 'vitest'

import { fixtureTopic } from './fixture-topic.js'
import { createWireHub } from './log-hub-over-wire.js'

const utf8 = new TextEncoder()
const flush = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms))

describe('LogHub over the real hub-server wire', () => {
  test('publish, fetchTopic and push delivery all cross the wire', async () => {
    const hub = createWireHub({ authorize: () => true })
    const aliceID = randomIdentity()
    const bobID = randomIdentity()
    const alice = hub.connect(aliceID)
    const bob = hub.connect(bobID)

    const received: Array<string> = []
    const subscription = bob.receive({ subscriberDID: bobID.id })
    void (async () => {
      for await (const message of subscription) {
        received.push(new TextDecoder().decode(message.payload))
      }
    })()
    await flush()
    await bob.subscribe({ subscriberDID: bobID.id, topicID: fixtureTopic('smoke') })
    await flush()

    await alice.publish({
      senderDID: aliceID.id,
      topicID: fixtureTopic('smoke'),
      payload: utf8.encode('pushed'),
      retain: 'log',
    })
    await flush()

    expect(received).toEqual(['pushed'])

    const fetched = await bob.fetchTopic({
      subscriberDID: bobID.id,
      topicID: fixtureTopic('smoke'),
    })
    expect(fetched.messages.map((m) => new TextDecoder().decode(m.payload))).toEqual(['pushed'])
    expect(fetched.head).not.toBeNull()

    subscription.return?.()
    await hub.dispose()
  })
})

describe('Durable ack over the wire', () => {
  test('a mailbox frame every recipient acks is reclaimed: not redelivered to a fresh receive', async () => {
    const hub = createWireHub({ authorize: () => true })
    const aliceID = randomIdentity()
    const bobID = randomIdentity()
    const alice = hub.connect(aliceID)
    let bob = hub.connect(bobID)
    const topicID = fixtureTopic('ack-reclaim')

    await bob.subscribe({ subscriberDID: bobID.id, topicID })
    const firstSub = bob.receive({ subscriberDID: bobID.id })
    const firstIterator = firstSub[Symbol.asyncIterator]()

    await alice.publish({ senderDID: aliceID.id, topicID, payload: utf8.encode('mailbox-msg') })
    await flush()

    const first = await firstIterator.next()
    expect(first.done).toBe(false)
    const sequenceID = first.value?.sequenceID as string
    await firstSub.ack?.(sequenceID)
    await flush()
    firstSub.return?.()

    await bob.disconnect()
    bob = hub.connect(bobID)

    const receivedAfterAck: Array<string> = []
    const freshSub = bob.receive({ subscriberDID: bobID.id })
    void (async () => {
      for await (const message of freshSub) {
        receivedAfterAck.push(new TextDecoder().decode(message.payload))
      }
    })()
    await flush()
    expect(receivedAfterAck).toEqual([])

    freshSub.return?.()
    await hub.dispose()
  })

  test('a mailbox frame that is not acked is redelivered to a fresh receive', async () => {
    const hub = createWireHub({ authorize: () => true })
    const aliceID = randomIdentity()
    const bobID = randomIdentity()
    const alice = hub.connect(aliceID)
    let bob = hub.connect(bobID)
    const topicID = fixtureTopic('ack-redeliver')

    await bob.subscribe({ subscriberDID: bobID.id, topicID })
    const firstSub = bob.receive({ subscriberDID: bobID.id })
    const firstIterator = firstSub[Symbol.asyncIterator]()

    await alice.publish({ senderDID: aliceID.id, topicID, payload: utf8.encode('mailbox-msg') })
    await flush()

    const first = await firstIterator.next()
    expect(first.done).toBe(false)
    firstSub.return?.()

    await bob.disconnect()
    bob = hub.connect(bobID)

    const receivedAfterReconnect: Array<string> = []
    const freshSub = bob.receive({ subscriberDID: bobID.id })
    void (async () => {
      for await (const message of freshSub) {
        receivedAfterReconnect.push(new TextDecoder().decode(message.payload))
      }
    })()
    await flush()
    expect(receivedAfterReconnect).toEqual(['mailbox-msg'])

    freshSub.return?.()
    await hub.dispose()
  })

  test('a log-class frame survives every ack and still serves from fetchTopic', async () => {
    const hub = createWireHub({ authorize: () => true })
    const aliceID = randomIdentity()
    const bobID = randomIdentity()
    const alice = hub.connect(aliceID)
    let bob = hub.connect(bobID)
    const topicID = fixtureTopic('ack-log-survives')

    await bob.subscribe({ subscriberDID: bobID.id, topicID })
    const subscription = bob.receive({ subscriberDID: bobID.id })
    const iterator = subscription[Symbol.asyncIterator]()

    const published = await alice.publish({
      senderDID: aliceID.id,
      topicID,
      payload: utf8.encode('commit'),
      retain: 'log',
    })
    await flush()

    const next = await iterator.next()
    expect(next.done).toBe(false)
    const sequenceID = next.value?.sequenceID as string
    await subscription.ack?.(sequenceID)
    await flush()
    subscription.return?.()

    const fetched = await bob.fetchTopic({ subscriberDID: bobID.id, topicID })
    expect(fetched.messages.map((message) => message.sequenceID)).toEqual([published.sequenceID])
    expect(fetched.head).toBe(published.sequenceID)

    await bob.disconnect()
    bob = hub.connect(bobID)
    const receivedAfterAck: Array<string> = []
    const freshSub = bob.receive({ subscriberDID: bobID.id })
    void (async () => {
      for await (const message of freshSub) {
        receivedAfterAck.push(new TextDecoder().decode(message.payload))
      }
    })()
    await flush()
    expect(receivedAfterAck).toEqual([])

    freshSub.return?.()
    await hub.dispose()
  })
})
