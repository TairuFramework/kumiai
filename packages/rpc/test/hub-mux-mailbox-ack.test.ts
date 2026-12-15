import type { LogHub } from '@kumiai/hub-tunnel'
import { describe, expect, test } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { hubWithAckOverride } from './fixtures/hub-with-ack-override.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

function hubCountingAcks(instance: DurableFakeHub): { hub: LogHub; ackCalls: () => number } {
  let calls = 0
  const hub = hubWithAckOverride(instance, (subscription, sequenceID) => {
    calls += 1
    return subscription.ack?.(sequenceID)
  })
  return { hub, ackCalls: () => calls }
}

describe('the mailbox facade relays its ack', () => {
  test('a scoped receive acks the frame it read', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const iterator = subscription[Symbol.asyncIterator]()
    await flush()

    await hub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    const next = await iterator.next()
    expect(next.done).toBe(false)

    expect(hub.ackedCount('bob')).toBe(0)
    await subscription.ack?.(next.value.sequenceID)
    await flush()
    expect(hub.ackedCount('bob')).toBe(1)

    subscription.return?.()
    await mux.dispose()
  })

  test('a scoped receive is not a holder for another topic', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })

    let ackY: (() => void) | undefined
    mux.onInbound({
      topicID: 'topic:y',
      listener: (_message, ack) => {
        ackY = ack
      },
    })
    await flush()

    await hub.publish({
      senderDID: 'alice',
      topicID: 'topic:y',
      payload: new Uint8Array([1]),
    })
    await flush()

    ackY?.()
    await flush()

    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('closing after receiving a message abandons the claim rather than acking it', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({ hub: wrappedHub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const iterator = subscription[Symbol.asyncIterator]()
    await flush()

    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    const next = await iterator.next()
    expect(next.done).toBe(false)

    subscription.return?.()
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })

  test('closing with a frame still queued and never read produces no upstream ack', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({ hub: wrappedHub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    await flush()

    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([2]),
    })
    await flush()

    subscription.return?.()
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })

  test("the consumer's explicit ack still produces exactly one upstream ack", async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({ hub: wrappedHub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const iterator = subscription[Symbol.asyncIterator]()
    await flush()

    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    const next = await iterator.next()
    expect(next.done).toBe(false)

    await subscription.ack?.(next.value.sequenceID)
    await flush()
    expect(ackCalls()).toBe(1)

    subscription.return?.()
    await mux.dispose()
    expect(ackCalls()).toBe(1)
  })

  test('a closed sink does not strand a co-held entry', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({ hub: wrappedHub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const a = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const b = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const iterA = a[Symbol.asyncIterator]()
    const iterB = b[Symbol.asyncIterator]()
    await flush()

    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    await iterA.next()
    const nextB = await iterB.next()

    a.return?.()
    await flush()
    expect(ackCalls()).toBe(0)

    await b.ack?.(nextB.value.sequenceID)
    await flush()
    expect(ackCalls()).toBe(1)

    b.return?.()
    await mux.dispose()
  })

  test('acking a sequenceID after its sink already closed produces no upstream ack', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({ hub: wrappedHub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    const iterator = subscription[Symbol.asyncIterator]()
    await flush()

    await wrappedHub.publish({
      senderDID: 'alice',
      topicID: 'topic:x',
      payload: new Uint8Array([1]),
    })
    const next = await iterator.next()
    expect(next.done).toBe(false)

    subscription.return?.()
    await flush()

    await subscription.ack?.(next.value.sequenceID)
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })
})
