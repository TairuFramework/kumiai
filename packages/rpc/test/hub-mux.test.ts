import type { StoredMessage } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF, toUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createHubMux } from '../src/hub-mux.js'

const flush = () => new Promise((r) => setTimeout(r, 10))

describe('createHubMux', () => {
  test('bus.subscribe receives payloads published to the topic (one real subscribe)', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const got: Array<string> = []
    const unsub = mux.bus.subscribe({
      topicID: 'topic:x',
      onMessage: (bytes) => got.push(toUTF(bytes)),
    })
    expect(hub.subscriberCount('topic:x')).toBe(1)

    await hub.publish({ senderDID: 'alice', topicID: 'topic:x', payload: fromUTF('m1') })
    await flush()
    expect(got).toEqual(['m1'])

    unsub()
    expect(hub.subscriberCount('topic:x')).toBe(1)
    await mux.dispose()
  })

  test('the last listener leaving does not unsubscribe', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const a = mux.bus.subscribe({ topicID: 'topic:y', onMessage: () => {} })
    const b = mux.onInbound({ topicID: 'topic:y', listener: () => {} })
    expect(hub.subscriberCount('topic:y')).toBe(1)
    a()
    b()
    expect(hub.subscriberCount('topic:y')).toBe(1)
    await mux.dispose()
  })

  test('retainTopic subscribes with no listener and passes its options to the hub', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    mux.retainTopic('topic:r', { retention: 4321 })
    expect(hub.subscriberCount('topic:r')).toBe(1)
    expect(hub.requestedRetention('topic:r')).toBe(4321)
    await mux.dispose()
  })

  test('onInbound fires before sinks receive, exposing senderDID', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const order: Array<string> = []
    const senders: Array<string> = []
    mux.onInbound({
      topicID: 'topic:z',
      listener: (msg: StoredMessage) => {
        order.push('onInbound')
        senders.push(msg.senderDID)
      },
    })
    const sub = mux.mailbox.receive({ subscriberDID: 'bob' })
    void (async () => {
      for await (const _msg of sub) order.push('sink')
    })()
    await flush()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:z', payload: fromUTF('m') })
    await flush()
    expect(order).toEqual(['onInbound', 'sink'])
    expect(senders).toEqual(['alice'])
    sub.return?.()
    await mux.dispose()
  })

  test('hubLike.publish forwards the provided senderDID', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const other = createHubMux({ hub, localDID: 'carol' })
    let seen: StoredMessage | undefined
    other.onInbound({
      topicID: 'topic:p',
      listener: (msg) => {
        seen = msg
      },
    })
    await mux.mailbox.publish({ senderDID: 'bob', topicID: 'topic:p', payload: fromUTF('hey') })
    await flush()
    expect(seen?.senderDID).toBe('bob')
    expect(toUTF(seen?.payload ?? new Uint8Array())).toBe('hey')
    await mux.dispose()
    await other.dispose()
  })

  test('dispose stops the drain and leaves the subscriptions standing', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const got: Array<string> = []
    mux.bus.subscribe({ topicID: 'topic:q', onMessage: (bytes) => got.push(toUTF(bytes)) })
    expect(hub.subscriberCount('topic:q')).toBe(1)

    await mux.dispose()

    await hub.publish({ senderDID: 'alice', topicID: 'topic:q', payload: fromUTF('m1') })
    await flush()
    expect(got).toEqual([])

    expect(hub.subscriberCount('topic:q')).toBe(1)
  })

  test('a sink created inside an onInbound listener receives the triggering message (lazy-accept race)', async () => {
    const hub = new FakeHub()
    const mux = createHubMux({ hub, localDID: 'bob' })
    const got: Array<string> = []
    let started = false
    mux.onInbound({
      topicID: 'topic:lazy',
      listener: () => {
        if (started) return
        started = true
        const sub = mux.mailbox.receive({ subscriberDID: 'bob' })
        void (async () => {
          for await (const msg of sub) got.push(toUTF(msg.payload))
        })()
      },
    })

    await hub.publish({ senderDID: 'alice', topicID: 'topic:lazy', payload: fromUTF('first') })
    await flush()
    expect(got).toEqual(['first'])
    await mux.dispose()
  })
})
