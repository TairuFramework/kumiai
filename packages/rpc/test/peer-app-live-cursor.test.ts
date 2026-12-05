import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { describe, expect, test } from 'vitest'

import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('the live lane and the drain share one read position', () => {
  test('a frame published while this peer is mid-walk is delivered, exactly once', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x51)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    await flush()

    const appTopic = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })

    for (let index = 0; index < 4; index++) {
      await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    }
    await flush()
    expect(alice.mls.epoch()).toBe(5)

    const realFetchTopic = hub.fetchTopic.bind(hub)
    let bobAppPulls = 0
    ;(hub as { fetchTopic: (p: HubFetchTopicParams) => Promise<HubFetchTopicResult> }).fetchTopic =
      async (params) => {
        const result = await realFetchTopic(params)
        if (params.subscriberDID === 'bob' && params.topicID === appTopic) {
          bobAppPulls += 1
          if (bobAppPulls === 1) {
            await alice.peer
              .protocol('chat')
              .dispatch('chat/posted', { data: { text: 'published mid-walk' } })
          }
        }
        return result
      }

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()
    await flush()

    expect(bob.mls.epoch()).toBe(5)
    expect(seen).toEqual([{ text: 'published mid-walk' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a restart does not re-deliver what the live lane already delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x52)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'read live' } })
    await flush()

    expect(seen).toEqual([{ text: 'read live' }])
    expect(bob.mls.epoch()).toBe(1)

    await bob.peer.dispose()
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    await flush()
    await flush()

    expect(restarted.mls.epoch()).toBe(1)
    expect(seen).toEqual([{ text: 'read live' }])

    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const published = hub.published.filter((message) => message.topicID === topicID)
    expect(published).toHaveLength(1)
    expect(bob.appCursorStore.stored(topicID)).toBe(published[0]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
