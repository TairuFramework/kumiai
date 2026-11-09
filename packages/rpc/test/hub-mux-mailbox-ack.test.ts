import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { describe, expect, test } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { hubWithAckOverride } from './fixtures/hub-with-ack-override.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

/**
 * Spies on the raw upstream `ack`, counting calls rather than distinct sequenceIDs.
 * `DurableFakeHub.ackedCount` is the size of a `Set`, so it cannot tell a single ack from a
 * duplicate one — this counts the underlying calls directly instead.
 */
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
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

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
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    // Held open and never read or acked: if this scoped sink were (wrongly) a holder for every
    // topic rather than just its own, it would keep a topic:y frame pending forever, since
    // nothing here ever closes or acks it.
    mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })

    let ackY: (() => void) | undefined
    mux.onInbound('topic:y', (_message, ack) => {
      ackY = ack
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

    // The topic:x-scoped sink never held this frame, so the listener's own ack alone frees it.
    // Were the sink unscoped, it would still be an outstanding holder and this would never reach 1.
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('closing after receiving a message abandons the claim rather than acking it', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub: wrappedHub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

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

    // Closed without ever acking: a consumer that has not read a frame to completion has not
    // handled it, so closing must not tell the hub it was durably handled. The claim is
    // abandoned — dropped from `pending` — not acked; the hub keeps it for the next drain.
    subscription.return?.()
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })

  test('closing with a frame still queued and never read produces no upstream ack', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub: wrappedHub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

    mux.mailbox.subscribe({ subscriberDID: 'bob', topicID: 'topic:x' })
    const subscription = mux.mailbox.receive({ subscriberDID: 'bob', topicID: 'topic:x' })
    await flush()

    // Two frames delivered, neither ever pulled via `next()` — they sit unread in `queue`.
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

    // The old (wrong) rule acked on queue rather than on hand-out, producing two upstream acks
    // for frames this consumer never read — a silent loss against a durable hub. Closing must
    // abandon both claims instead.
    subscription.return?.()
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })

  test("the consumer's explicit ack still produces exactly one upstream ack", async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub: wrappedHub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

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
    // Closing after the explicit ack must not produce a second one for the same frame.
    expect(ackCalls()).toBe(1)
  })

  test('a closed sink does not strand a co-held entry', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub: wrappedHub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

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

    // B is now the sole holder. A left in `holders` would swallow this ack entirely.
    await b.ack?.(nextB.value.sequenceID)
    await flush()
    expect(ackCalls()).toBe(1)

    b.return?.()
    await mux.dispose()
  })

  test('acking a sequenceID after its sink already closed produces no upstream ack', async () => {
    const { hub: wrappedHub, ackCalls } = hubCountingAcks(new DurableFakeHub())
    const mux = createHubMux({
      sourceWire: createMemorySourceWire(),
      hub: wrappedHub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
    })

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

    // The claim was abandoned on close, not left behind for a later ack to find and release.
    await subscription.ack?.(next.value.sequenceID)
    await flush()
    expect(ackCalls()).toBe(0)

    await mux.dispose()
  })
})
