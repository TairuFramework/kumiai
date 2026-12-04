import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { describe, expect, test } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppWindowPruned } from '../src/app-cursor.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

class FlakyFetchHub extends DurableFakeHub {
  #failOnce = new Set<string>()

  failNextFetch(topicID: string): void {
    this.#failOnce.add(topicID)
  }

  override async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
    if (this.#failOnce.delete(params.topicID)) {
      throw new Error(`the hub is unreachable for ${params.topicID}`)
    }
    return super.fetchTopic(params)
  }
}

describe('the drain retains future claims and passes no epoch it failed to read', () => {
  test('a far-future claim blocks the cursor', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x91)
    const seen: Array<unknown> = []
    const pruned: Array<AppWindowPruned> = []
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    const forged = createFakeCrypto({ epoch: 65535, localDID: 'mallory' })
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await forged.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'from nowhere' } }),
      }),
    })
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        handlers,
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'at epoch one' }])

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(posted[0]?.sequenceID)
    expect(pruned).toEqual([])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a frame the commit log justifies keeps its place, and the cursor passes it only on delivery', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x92)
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1)
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch three' } })
    await flush()
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(3)
    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'at epoch three' }])

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.history(topicID)).toEqual([
      posted[0]?.sequenceID,
      posted[1]?.sequenceID,
    ])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('bytes that are not a frame claim no epoch, however their leading bytes read', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x97)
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: new Uint8Array([0x03, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1)

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(3)
    expect(seen).toEqual([{ text: 'at epoch one' }])

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.history(topicID)).toEqual([frames[1]?.sequenceID])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a drain whose pull fails does not ratchet past the epoch it could not read', async () => {
    const hub = new FlakyFetchHub()
    const recoverySecret = new Uint8Array(32).fill(0x93)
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch two' } })
    await flush()
    await flush()
    expect(alice.mls.epoch()).toBe(2)

    hub.failNextFetch(topicID)
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([])
    expect(restarted.mls.epoch()).toBe(1)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()

    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'at epoch two' }])
    expect(restarted.mls.epoch()).toBe(3)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a frame published while the walk is still walking is picked up by it', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x94)
    const seen: Array<unknown> = []
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret, options: { epoch: 1 } })
    await flush()
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    expect(alice.mls.epoch()).toBe(2)

    let injected = false
    const handlers = {
      'chat/posted': async (ctx: { data: unknown }) => {
        seen.push(ctx.data)
        if (injected) return
        injected = true
        const atTwo = createFakeCrypto({ epoch: 2, localDID: 'alice' })
        hub.detach('bob')
        await hub.publish({
          senderDID: 'alice',
          topicID,
          retain: 'log',
          payload: await atTwo.wrap({
            bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'mid-walk, at two' } }),
            aad: encodeAppAAD({ topicID, intent: 'log' }),
          }),
        })
        hub.reattach('bob')
      },
    }

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(2)
    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'mid-walk, at two' }])

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(posted[1]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})

describe('the drain delivers only what the live lane would', () => {
  test('a retained frame naming an ephemeral procedure is not delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x95)
    const posted: Array<unknown> = []
    const changed: Array<unknown> = []
    const handlers = {
      'chat/posted': (ctx: { data: unknown }) => void posted.push(ctx.data),
      'chat/changed': (ctx: { data: unknown }) => void changed.push(ctx.data),
    }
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'a logged event' } })
    await flush()
    const atOne = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    await atOne.wrap({ bytes: new Uint8Array() })
    await hub.publish({
      senderDID: 'alice',
      topicID,
      retain: 'log',
      payload: await atOne.wrap({
        bytes: encodeEventFrame({ prc: 'chat/changed', data: { text: 'alice is typing' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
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

    expect(posted).toEqual([{ text: 'a logged event' }])
    expect(changed).toEqual([])

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(frames[1]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a retained event frame whose data is shaped like a control frame is delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x98)
    const posted: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void posted.push(ctx.data) }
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

    const atOne = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    await hub.publish({
      senderDID: 'alice',
      topicID,
      retain: 'log',
      payload: await atOne.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { kind: 'req', rid: 'x' } }),
        aad: encodeAppAAD({ topicID, intent: 'log' }),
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

    expect(posted).toEqual([{ kind: 'req', rid: 'x' }])

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(1)
    expect(bob.appCursorStore.stored(topicID)).toBe(frames[0]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test("a member's own frame in the log is not delivered back to it", async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x96)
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

    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'bob said this' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'alice said this' } })
    await flush()
    await flush()
    expect(seen).toEqual([{ text: 'alice said this' }])

    await bob.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'alice said more' } })
    await flush()
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'alice said this' }, { text: 'alice said more' }])
    expect(seen).not.toContainEqual({ text: 'bob said this' })

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(3)
    expect(bob.appCursorStore.stored(topicID)).toBe(frames[2]?.sequenceID)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
