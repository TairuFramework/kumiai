import { encodeEventFrame } from '@kumiai/broadcast'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('the retained drain binds expectedAAD to the cursor topic', () => {
  test('a frame sealed for one topic does not open on another lane', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x99)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const otherTopicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'other-protocol',
    })

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'genuine' } })

    const forged = createFakeCrypto({ epoch: 1, localDID: 'mallory' })
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await forged.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'wrong topic' } }),
        aad: encodeAppAAD({ topicID: otherTopicID, intent: 'log' }),
      }),
    })
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'genuine' }])

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(frames[1]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a pre-upgrade empty-AAD retained frame is rejected and the cursor advances (invalidation)', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x9a)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'genuine' } })

    const legacy = createFakeCrypto({ epoch: 1, localDID: 'mallory' })
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await legacy.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'legacy, unbound' } }),
        aad: fromUTF(topicID),
      }),
    })
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'genuine' }])

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(frames[1]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('malformed retained frames are passed over in one read and the next event is delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x9b)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()
    await bob.peer.dispose()
    hub.detach('bob')

    const mallory = createFakeCrypto({ epoch: 1, localDID: 'mallory' })
    const nulls = Array.from({ length: 20 }, () => 'null')
    for (const text of [...nulls, '7', '[]', '{"payload":null}', '{"payload":[]}', 'not json']) {
      await hub.publish({
        senderDID: 'mallory',
        topicID,
        retain: 'log',
        payload: await mallory.wrap({
          bytes: fromUTF(text),
          aad: encodeAppAAD({ topicID, intent: 'log' }),
        }),
      })
    }
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'genuine' } })

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await vi.waitFor(() => expect(seen).toEqual([{ text: 'genuine' }]))
    const frames = hub.published.filter((message) => message.topicID === topicID)
    await vi.waitFor(() =>
      expect(bob.appCursorStore.stored(topicID)).toBe(frames.at(-1)?.sequenceID),
    )

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
