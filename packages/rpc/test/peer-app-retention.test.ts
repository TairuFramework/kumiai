import { BROADCAST_VERSION } from '@kumiai/broadcast'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { toUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { memoryApplicationPorts } from './fixtures/app-publication.js'
import { createDurableTestCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { memoryOperationHost } from './fixtures/peer.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

/**
 * A per-procedure `retain: 'log'` marker declared in the group protocol makes a logged event
 * pull-drainable — retained by the hub and readable back with `fetchTopic` — while ephemeral
 * events (the default) and all RPC stay on the live mailbox lane. Both classes may share one
 * topic: `fetchTopic` returns only the logged frames.
 */
const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  'room/typing': { type: 'event', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

function makePeer(hub: FakeHub, localDID: string, handlers: Record<string, unknown>) {
  const crypto = createDurableTestCrypto({ epoch: 1, localDID })
  const mls = createMemoryGroupMLS({
    durableClock: crypto.durableClock,
    recoverySecret: new Uint8Array(32).fill(91),
    localDID,
    epoch: 1,
  })
  const peer = createGroupPeer<Protocols>({
    sourceWire: createMemorySourceWire(),
    completion: createTestCompletion(mls.control().key, crypto.pending),
    openedDeliveryContext,
    mls,
    ...memoryApplicationPorts(mls, crypto),
    appOutboxLimit: 16,
    ...memoryOperationHost(mls),
    anchorStore: createMemoryAnchorStore({ backing: mls.anchorStore() }),
    appCursorStore: createMemoryAppCursorStore(),
    hub,
    crypto,
    localDID,
    protocols: { room },
    handlers: { room: handlers } as never,
  })
  return { peer, crypto }
}

describe('per-procedure retention for app events', () => {
  test('a logged event is delivered live and is pull-drainable; an ephemeral event is live only', async () => {
    const hub = new FakeHub()
    const postedSeen: Array<unknown> = []
    const typingSeen: Array<unknown> = []

    const alice = makePeer(hub, 'alice', {})
    const bob = makePeer(hub, 'bob', {
      'room/posted': (ctx: { data: unknown }) => void postedSeen.push(ctx.data),
      'room/typing': (ctx: { data: unknown }) => void typingSeen.push(ctx.data),
    })
    const { secret } = await alice.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const topicID = protocolTopic({ secret, epoch: 1, protocol: 'room' })
    await vi.waitFor(() => expect(hub.subscriberCount(topicID)).toBe(2), { timeout: 25_000 })

    // Both procedures share the one `room` topic. The logged one is dispatched to the log lane,
    // the ephemeral one to the live mailbox lane.
    await alice.peer.protocol('room').dispatch('room/posted', { data: { text: 'kept' } })
    await alice.peer.protocol('room').dispatch('room/typing', { data: { text: 'gone' } })

    // Both reach the online subscriber's handler live — the logged event is not diverted off the
    // live path by being retained.
    await vi.waitFor(
      () => {
        expect(postedSeen).toEqual([{ text: 'kept' }])
        expect(typingSeen).toEqual([{ text: 'gone' }])
      },
      { timeout: 25_000 },
    )

    // Only the logged event is retained: draining the topic returns it and nothing else, decoded
    // to its plaintext — proving pull-ability independently of the live delivery above.
    const drained = await hub.fetchTopic({ subscriberDID: 'bob', topicID })
    expect(drained.messages).toHaveLength(1)

    // Opened by a member of the group that has NOT already read this frame, and not by bob's own
    // crypto: opening is a consuming operation on the real port (a ratchet generation is spent),
    // and bob's peer opened this frame on the live lane above. The claim under test is that the
    // frame is RETAINED and openable at this epoch, which is exactly what a fresh reader shows.
    const reader = createDurableTestCrypto({ epoch: 1, localDID: 'carol' })
    const [firstMessage] = drained.messages
    if (firstMessage === undefined) throw new Error('expected a drained message')
    const opened = await reader.unwrap({ bytes: firstMessage.payload })
    // `v` included deliberately: the retained bytes are produced by `encodeEventFrame` off the
    // transport, and a retained frame that omitted the wire version would be refused by the
    // decode a live one passes. Pinning it here is what says the two paths agree.
    expect(JSON.parse(toUTF(opened.payload))).toEqual({
      v: BROADCAST_VERSION,
      payload: { typ: 'event', prc: 'room/posted', data: { text: 'kept' } },
    })

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('retain:log on a request procedure is rejected at the type level and at runtime', () => {
    expect(() =>
      defineGroupProtocol({
        // @ts-expect-error only 'event' procedures may declare retain; request is always ephemeral
        'room/ask': {
          type: 'request',
          retain: 'log',
          param: { type: 'object' },
          result: { type: 'object' },
        },
      }),
    ).toThrow(/retain/)
  })
})
