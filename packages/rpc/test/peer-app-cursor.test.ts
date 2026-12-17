import { encodeEventFrame } from '@kumiai/broadcast'
import { describe, expect, test } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppWindowPruned } from '../src/app-cursor.js'
import { createAppLane } from '../src/app-lane.js'
import { createGroupPeer } from '../src/peer.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { chat, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 50) => new Promise((r) => setTimeout(r, ms))

describe('the app-lane drain reads from a durable position and reports what aged out below it', () => {
  test('a restarted peer reads from its position, and does not re-deliver what it delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x81)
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
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'one' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'two' } })
    await flush()
    expect(seen).toEqual([])

    const first = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()
    expect(seen).toEqual([{ text: 'one' }, { text: 'two' }])

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBe(posted[1]?.sequenceID)

    await first.peer.dispose()
    const second = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: first, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'one' }, { text: 'two' }])

    await alice.peer.dispose()
    await second.peer.dispose()
  })

  test('a justified frame ahead of a stranded peer is never passed, however often it restarts', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x82)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }

    await publishCommit({ hub, senderDID: 'bob', recoverySecret, epoch: 1 })
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 2 })
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 3 })

    const atOne = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const atFour = createFakeCrypto({ epoch: 4, localDID: 'alice' })
    for (const [crypto, text] of [
      [atOne, 'at epoch one'],
      [atFour, 'from epoch four'],
    ] as const) {
      await hub.publish({
        senderDID: 'alice',
        topicID,
        retain: 'log',
        payload: await crypto.wrap({
          bytes: encodeEventFrame({ prc: 'chat/posted', data: { text } }),
          aad: encodeAppAAD({ topicID, intent: 'log' }),
        }),
      })
    }
    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)

    const first = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers, recovery },
    })
    await flush(300)
    expect(first.mls.epoch()).toBe(1)

    expect(seen).toEqual([{ text: 'at epoch one' }])
    expect(first.appCursorStore.stored(topicID)).toBe(posted[0]?.sequenceID)

    let previous = first
    for (let restart = 0; restart < 2; restart++) {
      await previous.peer.dispose()
      const next = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret,
        options: {
          restartOf: previous,
          handlers,
          recovery,
        },
      })
      await flush(300)
      expect(next.mls.epoch()).toBe(1)
      expect(seen).toEqual([{ text: 'at epoch one' }])
      expect(next.appCursorStore.stored(topicID)).toBe(posted[0]?.sequenceID)
      previous = next
    }

    expect(hub.published.filter((m) => m.topicID === topicID)).toHaveLength(2)

    await previous.peer.dispose()
  })

  test('a window pruned below the position is delivered around and reported, naming the group', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x83)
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
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'read before the gap' } })
    await flush()

    const first = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()
    expect(seen).toEqual([{ text: 'read before the gap' }])
    await first.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'aged out unread' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'still retained' } })
    await flush()
    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(3)
    const survivor = posted[2]?.sequenceID as string
    hub.trim(topicID, survivor)
    expect(hub.oldest(topicID)).toBe(survivor)

    const second = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: first,
        handlers,
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'read before the gap' }, { text: 'still retained' }])

    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.groupID).toBe(commitTopic(recoverySecret))
    expect(pruned[0]?.protocol).toBe('chat')
    expect(pruned[0]?.cursor).toBe(posted[0]?.sequenceID)
    expect(pruned[0]?.oldest).toBe(survivor)

    await alice.peer.dispose()
    await second.peer.dispose()
  })

  test('a removed cursor alone is not a pruned window', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x84)
    const pruned: Array<AppWindowPruned> = []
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
      options: {
        epoch: 1,
        handlers: { 'chat/posted': () => {} },
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'read' } })
    await flush()
    const cursor = hub.published.find((message) => message.topicID === topicID)?.sequenceID
    if (cursor == null) throw new Error('expected the peer to have read the first app frame')
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'retained' } })
    await flush()
    const appFrames = hub.published.filter((message) => message.topicID === topicID)
    const retained = appFrames[1]?.sequenceID
    if (retained == null) throw new Error('expected the later app frame to remain retained')
    hub.trim(topicID, retained)
    const fetch = await hub.fetchTopic({ subscriberDID: 'bob', topicID, after: cursor })
    expect(fetch.oldest).toBe(retained)
    expect(fetch.gap).toBe(false)

    hub.reattach('bob')
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(pruned).toHaveLength(0)
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('an empty pruned window is reported once with a null oldest position', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x85)
    const pruned: Array<AppWindowPruned> = []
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
      options: {
        epoch: 1,
        handlers: { 'chat/posted': () => {} },
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'read' } })
    await flush()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await flush()
    hub.trim(topicID, '999999999999')

    hub.reattach('bob')
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.oldest).toBeNull()
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()
    expect(pruned).toHaveLength(1)
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a fetch without a cursor never reports a pruned window', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x86)
    const pruned: Array<AppWindowPruned> = []
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await flush()
    hub.trim(topicID, '999999999999')
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/posted': () => {} },
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    await flush()

    expect(pruned).toHaveLength(0)
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a gap reported by a later page uses that page cursor', async () => {
    const cursor = '000000000001'
    const pageOne = Array.from({ length: 100 }, (_, index) => ({
      sequenceID: String(index + 2).padStart(12, '0'),
      payload: new Uint8Array(),
      senderDID: 'alice',
    }))
    const pageTwo = [{ sequenceID: '000000000102', payload: new Uint8Array(), senderDID: 'alice' }]
    const fetches: Array<string | undefined> = []
    const notices: Array<AppWindowPruned> = []
    const mux = {
      retainTopic: () => {},
      fetchTopic: async (params: { after?: string }) => {
        fetches.push(params.after)
        const secondPage = params.after === '000000000101'
        return {
          messages: secondPage ? pageTwo : pageOne,
          head: '000000000102',
          oldest: secondPage ? '000000000102' : '000000000002',
          gap: secondPage,
        }
      },
    }
    const lane = createAppLane({
      logSource: 'loopback:test',
      mux: mux as never,
      crypto: { pending: null, frameEpoch: () => null } as never,
      localDID: 'bob',
      protocols: { chat: {} as never },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      appCursorStore: { load: async () => cursor, save: async () => {} },
      onAppWindowPruned: (event) => void notices.push(event),
      anchor: () => ({ secret: new Uint8Array(), epoch: 1 }),
      groupID: () => 'group',
    })

    await lane.deliver()

    expect(fetches).toEqual([cursor, '000000000101'])
    expect(notices).toEqual([
      {
        groupID: 'group',
        protocol: 'chat',
        cursor: '000000000101',
        oldest: '000000000102',
      },
    ])
    lane.dispose()
  })

  test('a retained suffix after a gap is reported with the fetch cursor and oldest position', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x87)
    const pruned: Array<AppWindowPruned> = []
    const topicID = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const first = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/posted': () => {} },
      },
    })
    await flush()

    await first.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'cursor' } })
    await flush()
    const cursor = hub.published.find((message) => message.topicID === topicID)?.sequenceID
    expect(cursor).toBeDefined()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: first,
        handlers: { 'chat/posted': () => {} },
        onAppWindowPruned: (event) => void pruned.push(event),
      },
    })
    hub.reattach('bob')
    await flush()
    expect(bob.appCursorStore.stored(topicID)).toBe(cursor)
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'survivor' } })
    await flush()
    const appFrames = hub.published.filter((message) => message.topicID === topicID)
    hub.trim(topicID, appFrames[2]?.sequenceID ?? '999999999999')

    hub.reattach('bob')
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.cursor).toBe(cursor)
    expect(pruned[0]?.oldest).toBe(appFrames[2]?.sequenceID)
    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})

test('log source validation precedes peer side effects', async () => {
  const topicCalls: Array<string> = []
  const hub = new DurableFakeHub()
  const subscribe = hub.subscribe.bind(hub)
  hub.subscribe = async (params) => {
    topicCalls.push(params.topicID)
    return subscribe(params)
  }
  const make = (logSource: string) =>
    createGroupPeer({
      logSource,
      hub,
      crypto: createFakeCrypto({ localDID: 'bob' }),
      localDID: 'bob',
      protocols: { chat },
      handlers: {
        chat: { 'chat/changed': () => {}, 'chat/posted': () => {}, 'chat/echo': () => ({}) },
      },
    })
  for (const source of ['', 'x'.repeat(129), '\n', '\u007f', 'é']) {
    expect(() => make(source)).toThrow(/logSource/)
    expect(topicCalls).toEqual([])
  }
  for (const source of [' ', 'x'.repeat(128)]) {
    const peer = make(source)
    await peer.dispose()
    await peer.drained()
  }
})

test('anchored cursor fixtures require authority', async () => {
  const store = createMemoryAppCursorStore({ anchored: true })
  const key = { source: 'hub:store', topicID: 'topic' }
  await expect(store.load(key)).rejects.toThrow(/authority/)
  await expect(store.save({ ...key, position: '0001' })).rejects.toThrow(/authority/)
  const exact = { ...key, authority: { audience: 'hub', chainID: 'chain', nodeID: 'node' } }
  await store.save({ ...exact, position: '0001' })
  expect(await store.load(exact)).toBe('0001')
  const reopened = await store.reopen()
  await expect(reopened.load(key)).rejects.toThrow(/authority/)
  await expect(reopened.save({ ...key, position: '0002' })).rejects.toThrow(/authority/)
  expect(await reopened.load(exact)).toBe('0001')
})
