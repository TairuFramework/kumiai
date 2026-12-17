import { BROADCAST_VERSION } from '@kumiai/broadcast'
import { FakeHub } from '@kumiai/rpc-testing'
import { toUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  'room/typing': { type: 'event', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

type MakePeerParams = {
  hub: FakeHub
  localDID: string
  handlers: Record<string, unknown>
}

function makePeer({ hub, localDID, handlers }: MakePeerParams) {
  const crypto = createFakeCrypto({ epoch: 1, localDID })
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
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

    const alice = makePeer({ hub, localDID: 'alice', handlers: {} })
    const bob = makePeer({
      hub,
      localDID: 'bob',
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void postedSeen.push(ctx.data),
        'room/typing': (ctx: { data: unknown }) => void typingSeen.push(ctx.data),
      },
    })
    await flush()

    await alice.peer.protocol('room').dispatch('room/posted', { data: { text: 'kept' } })
    await alice.peer.protocol('room').dispatch('room/typing', { data: { text: 'gone' } })
    await flush()

    expect(postedSeen).toEqual([{ text: 'kept' }])
    expect(typingSeen).toEqual([{ text: 'gone' }])

    const { secret } = await alice.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const topicID = protocolTopic({ secret, epoch: 1, protocol: 'room' })
    const drained = await hub.fetchTopic({ subscriberDID: 'bob', topicID })
    expect(drained.messages).toHaveLength(1)

    const reader = createFakeCrypto({ epoch: 1, localDID: 'carol' })
    const [firstMessage] = drained.messages
    if (firstMessage === undefined) throw new Error('expected a drained message')
    const opened = await reader.unwrap({ bytes: firstMessage.payload })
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
