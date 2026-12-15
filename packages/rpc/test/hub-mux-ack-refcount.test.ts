import { describe, expect, test } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { hubWithAckOverride } from './fixtures/hub-with-ack-override.js'

const flush = () => new Promise((r) => setTimeout(r, 30))
const payload = () => new Uint8Array([1])

describe('the mux refcounts acks across its holders', () => {
  test('hands an unmatched frame to only the first listener and waits for its ack', async () => {
    const hub = new DurableFakeHub()
    const upstreamAcks: Array<string> = []
    const mux = createHubMux({
      hub: hubWithAckOverride(hub, (subscription, sequenceID) => {
        upstreamAcks.push(sequenceID)
        return subscription.ack?.(sequenceID)
      }),
      localDID: 'bob',
    })
    mux.start()
    mux.retainTopic('topic:early')
    await hub.publish({ senderDID: 'alice', topicID: 'topic:early', payload: payload() })
    await new Promise((resolve) => setTimeout(resolve, 0))
    let deliveriesWithinTTL = 0
    let listenerAck: (() => void) | undefined
    try {
      const remove = mux.onInbound({
        topicID: 'topic:early',
        listener: (_message, ack) => {
          deliveriesWithinTTL += 1
          listenerAck = ack
        },
      })
      mux.onInbound({
        topicID: 'topic:early',
        listener: () => {
          deliveriesWithinTTL += 1
        },
      })
      expect(deliveriesWithinTTL).toBe(1)
      const upstreamAcksBeforeListenerAck = upstreamAcks.length
      expect(upstreamAcksBeforeListenerAck).toBe(0)
      remove()
      listenerAck?.()
      listenerAck?.()
      expect(hub.ackedCount('bob')).toBe(1)
      expect(upstreamAcks).toHaveLength(1)
      hub.redeliver('bob')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(deliveriesWithinTTL).toBe(1)
      expect(upstreamAcks).toHaveLength(1)
    } finally {
      await mux.dispose()
    }
  })

  test('the first listener owns every unmatched frame even when registration re-enters', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.start()
    try {
      mux.retainTopic('topic:early')
      await hub.publish({ senderDID: 'alice', topicID: 'topic:early', payload: payload() })
      await hub.publish({ senderDID: 'alice', topicID: 'topic:early', payload: payload() })
      await new Promise((resolve) => setTimeout(resolve, 0))
      let firstDeliveries = 0
      let secondDeliveries = 0
      mux.onInbound({
        topicID: 'topic:early',
        listener: (_message, ack) => {
          firstDeliveries += 1
          mux.onInbound({
            topicID: 'topic:early',
            listener: () => {
              secondDeliveries += 1
            },
          })
          ack()
        },
      })
      expect(firstDeliveries).toBe(2)
      expect(secondDeliveries).toBe(0)
      expect(hub.ackedCount('bob')).toBe(2)
    } finally {
      await mux.dispose()
    }
  })

  test('a listener registering at the TTL cutoff does not claim an unmatched frame', async () => {
    let clock = 1000
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', ackTTLMs: 60_000, monotonicNow: () => clock })
    mux.start()
    try {
      mux.retainTopic('topic:early')
      await hub.publish({ senderDID: 'alice', topicID: 'topic:early', payload: payload() })
      await new Promise((resolve) => setTimeout(resolve, 0))
      clock = 61_000
      let intermediateEpochDeliveries = 0
      mux.onInbound({
        topicID: 'topic:early',
        listener: (_message, ack) => {
          intermediateEpochDeliveries += 1
          ack()
        },
      })
      expect(intermediateEpochDeliveries).toBe(0)
      expect(hub.ackedCount('bob')).toBe(0)
      hub.redeliver('bob')
      await new Promise((resolve) => setTimeout(resolve, 0))
      expect(intermediateEpochDeliveries).toBe(1)
      expect(hub.ackedCount('bob')).toBe(1)
    } finally {
      await mux.dispose()
    }
  })

  test('one holder acking does not ack upstream while another still holds the message', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    let ackFirst: (() => void) | undefined
    let ackSecond: (() => void) | undefined
    mux.onInbound({
      topicID: 'topic:x',
      listener: (_message, ack) => {
        ackFirst = ack
      },
    })
    mux.onInbound({
      topicID: 'topic:x',
      listener: (_message, ack) => {
        ackSecond = ack
      },
    })
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()

    ackFirst?.()
    await flush()
    expect(hub.ackedCount('bob')).toBe(0)

    ackSecond?.()
    await flush()
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('a holder acking twice does not free a message another holder still holds', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    let ackFirst: (() => void) | undefined
    mux.onInbound({
      topicID: 'topic:x',
      listener: (_message, ack) => {
        ackFirst = ack
      },
    })
    mux.onInbound({ topicID: 'topic:x', listener: () => {} })
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()

    ackFirst?.()
    ackFirst?.()
    await flush()
    expect(hub.ackedCount('bob')).toBe(0)

    await mux.dispose()
  })

  test('a message no holder is interested in is left pending, not acked', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    mux.retainTopic('topic:unwatched')
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:unwatched', payload: payload() })
    await flush()

    expect(hub.ackedCount('bob')).toBe(0)

    await mux.dispose()
  })

  test('a message that arrives before its listener is registered is not acked, and still reaches the listener once one registers', async () => {
    const hub = new DurableFakeHub()
    hub.subscribe({ subscriberDID: 'bob', topicID: 'topic:inbox' })

    await hub.publish({ senderDID: 'alice', topicID: 'topic:inbox', payload: payload() })

    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    await flush()

    hub.redeliver('bob')
    await flush()
    expect(hub.ackedCount('bob')).toBe(0)

    const received: Array<Uint8Array> = []
    mux.onInbound({
      topicID: 'topic:inbox',
      listener: (message, ack) => {
        received.push(message.payload)
        ack()
      },
    })
    await flush()
    expect(received).toHaveLength(1)
    expect(hub.ackedCount('bob')).toBe(1)

    await mux.dispose()
  })

  test('an expired claim is pruned without acking upstream', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({
      hub,
      localDID: 'bob',
      onSubscribeFailed: () => {},
      ackTTLMs: 0,
    })
    mux.start()

    let ackFirst: (() => void) | undefined
    mux.onInbound({
      topicID: 'topic:x',
      listener: (_message, ack) => {
        ackFirst ??= ack
      },
    })
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()
    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()

    ackFirst?.()
    await flush()
    expect(hub.ackedCount('bob')).toBe(0)

    await mux.dispose()
  })

  test('a listener acking synchronously does not free a message a live sink still holds', async () => {
    const hub = new DurableFakeHub()
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()
    const sub = mux.mailbox.receive({ subscriberDID: 'bob' })
    void (async () => {
      for await (const _ of sub) {
      }
    })()
    mux.onInbound({
      topicID: 'topic:x',
      listener: (_message, ack) => {
        ack()
      },
    })
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()

    expect(hub.ackedCount('bob')).toBe(0)
    await mux.dispose()
  })

  test('a synchronously-throwing upstream ack does not break the drain', async () => {
    const instance = new DurableFakeHub()
    const hub = hubWithAckOverride(instance, () => {
      throw new Error('ack boom')
    })
    const mux = createHubMux({ hub, localDID: 'bob', onSubscribeFailed: () => {} })
    mux.start()

    const received: Array<string> = []
    mux.onInbound({
      topicID: 'topic:x',
      listener: (message, ack) => {
        received.push(message.sequenceID)
        ack()
      },
    })
    await flush()

    await instance.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()
    expect(received).toHaveLength(1)

    await instance.publish({ senderDID: 'alice', topicID: 'topic:x', payload: payload() })
    await flush()
    expect(received).toHaveLength(2)

    await mux.dispose()
  })
})
