import { encodeEventFrame } from '@kumiai/broadcast'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppWindowPruned } from '../src/app-cursor.js'
import { createAppLane } from '../src/app-lane.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { testAppLaneParams } from './fixtures/app-lane.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS, memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 50) => new Promise((r) => setTimeout(r, ms))

/**
 * Where a returning peer starts reading its app history from, and what it is told about the part
 * that is no longer there.
 *
 * Two invariants, and they hold each other up. A CURSOR MAY ONLY PASS A FRAME THAT IS DELIVERED OR
 * DEAD: a frame sealed at an epoch the walk has not reached yet is neither, it opens once the walk
 * gets there, and a position that passed it would drop it on the next restart — the exact loss the
 * position exists to stop. And A GAP BELOW RETENTION IS REPORTED, NEVER SILENT: the distance
 * between where this peer read to and where the hub's log now begins is the only place a missing
 * history is knowable at all, and it is knowable only because the position survived.
 */
describe('the app-lane drain reads from a durable position and reports what aged out below it', () => {
  /**
   * The position is what stops the re-read. Without it the drain pulls the segment from the hub's
   * oldest retained frame every time it comes up, and everything the handle can still open is
   * delivered to the host again — a returning member watching its own history replay.
   */
  test('a restarted peer reads from its position, and does not re-deliver what it delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x81)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })

    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers,
    })
    await flush()

    // Bob's process dies, and the group talks past him. Nothing pushes these at him later — a
    // subscription back-fills nothing — so the drain is the only thing that can deliver them.
    await bob.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'one' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'two' } })
    await flush()
    expect(seen).toEqual([])

    const first = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()
    expect(seen).toEqual([{ text: 'one' }, { text: 'two' }])

    // Both frames are delivered, so both are done, so the position sits on the second of them.
    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    // He dies again and comes back over the same durable state — the same handle at the same
    // epoch, so every one of those frames is still openable by him. The position is the only
    // thing standing between the host and a second copy of its own history.
    await first.peer.dispose()
    const second = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: first,
      handlers,
    })
    hub.reattach('bob')
    await flush()

    expect(seen).toEqual([{ text: 'one' }, { text: 'two' }])

    await alice.peer.dispose()
    await second.peer.dispose()
  })

  test('own-copy poison permits current app delivery and retains a future frame across restarts', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x82)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }

    // Bob's own commit, accepted by the hub at epoch 1, with his process dead before he adopted it
    // and no journal to repair him. He can never apply the frame that is his own commit.
    const own = await publishCommit({
      authenticator: memoryAuthenticator(
        createMemoryGroupMLS({ recoverySecret: recoverySecret, epoch: 1, localDID: 'bob' }),
      ),
      hub,
      senderDID: 'bob',
      recoverySecret,
      epoch: 1,
    })

    // Only the current frame can spend its message key.
    const atOne = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const atThree = createFakeCrypto({ epoch: 3, localDID: 'alice' })
    for (const [crypto, text] of [
      [atOne, 'at epoch one'],
      [atThree, 'from epoch three'],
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

    const first = makeMLSPeer(hub, 'bob', recoverySecret, { epoch: 1, handlers, recovery })
    await vi.waitFor(() => expect(first.appCursorStore.stored(topicID)).toBeNull())
    expect(first.mls.epoch()).toBe(1)

    expect(first.controlWalk.safetyHold()).toBeNull()
    await vi.waitFor(async () =>
      expect((await first.control.load()).cursor?.position).toBe(own.sequenceID),
    )
    expect(seen).toEqual([{ text: 'at epoch one' }])
    expect(first.appCursorStore.stored(topicID)).toBeNull()
    expect(JSON.parse(new TextDecoder().decode(first.crypto.saveState()))).toMatchObject({
      spent: ['1:alice:0'],
    })

    // Restarts retain the future frame without re-opening the delivered frame.
    let previous = first
    for (let restart = 0; restart < 2; restart++) {
      await previous.peer.dispose()
      const next = makeMLSPeer(hub, 'bob', recoverySecret, {
        restartOf: previous,
        handlers,
        recovery,
      })
      await next.peer.replay()
      expect(next.mls.epoch()).toBe(1)
      expect(next.controlWalk.safetyHold()).toBeNull()
      expect((await next.control.load()).cursor?.position).toBe(own.sequenceID)
      expect(seen).toEqual([{ text: 'at epoch one' }])
      expect(next.appCursorStore.stored(topicID)).toBeNull()
      expect(JSON.parse(new TextDecoder().decode(next.crypto.saveState()))).toMatchObject({
        spent: ['1:alice:0'],
      })
      previous = next
    }

    // The future frame remains available.
    expect(hub.published.filter((m) => m.topicID === topicID)).toHaveLength(2)

    await previous.peer.dispose()
  })

  /**
   * The hub's retention floor moves past the place a peer had read to. The frames in between are
   * gone — no member, no epoch and no key brings them back — so the only question left is whether
   * anybody says so. The peer's own position is the sole evidence: without it, a log starting at
   * the floor and a log this peer had read to the floor look identical.
   */
  test('a window pruned below the position is delivered around and reported, naming the group', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x83)
    const seen: Array<unknown> = []
    const pruned: Array<AppWindowPruned> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })

    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers,
    })
    await flush()

    await bob.peer.dispose()
    hub.detach('bob')
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'read before the gap' } })
    await flush()

    // Bob reads that one and records where he got to. The gap below is measured from here.
    const first = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()
    expect(seen).toEqual([{ text: 'read before the gap' }])
    await first.peer.dispose()
    const prior = hub.published.find((message) => message.topicID === topicID)?.sequenceID
    if (prior === undefined) throw new Error('Missing prior cursor')
    await first.appCursorStore.save({ topicID, position: prior })
    hub.detach('bob')

    // He is away long enough for the group to talk and for the hub's window to close over part of
    // it: the frame he read, and one he never did, both age out. The survivor is still his.
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'aged out unread' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'still retained' } })
    await flush()
    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(3)
    const survivor = posted[2]?.sequenceID as string
    hub.trim(topicID, survivor)
    expect(hub.oldest(topicID)).toBe(survivor)

    const second = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: first,
      handlers,
      onAppWindowPruned: (event) => void pruned.push(event),
    })
    hub.reattach('bob')
    await flush()

    // (a) What survived is still delivered. A gap is a notice, not a reason to hand a returning
    // member less than the hub still holds.
    expect(seen).toEqual([{ text: 'read before the gap' }, { text: 'still retained' }])

    // (b) And the gap is reported, naming the group it is in and both of its edges: the place this
    // peer read to, and the place the hub's log now begins. No date — the host renders "messages
    // since <when>" from its own clock, off positions rpc can actually vouch for.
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
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers: { 'chat/posted': () => {} },
      onAppWindowPruned: (event) => void pruned.push(event),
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
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
    })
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
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers: { 'chat/posted': () => {} },
      onAppWindowPruned: (event) => void pruned.push(event),
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'read' } })
    await flush()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await flush()
    hub.trim(topicID, '999999999999')

    hub.reattach('bob')
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
    })
    await flush()

    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.oldest).toBeNull()
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
    })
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
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await flush()
    hub.trim(topicID, '999999999999')
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers: { 'chat/posted': () => {} },
      onAppWindowPruned: (event) => void pruned.push(event),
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
    const lane = createAppLane(
      testAppLaneParams({
        groupKey: { groupID: 'group', incarnation: 1 },
        mux: mux as never,
        appliedEpoch: () => 1,
        crypto: { pending: null, frameEpoch: () => null } as never,
        localDID: 'bob',
        protocols: { chat: {} as never },
        eventHandlers: new Map(),
        retentionSeconds: 60,
        appCursorStore: { load: async () => cursor, save: async () => {} },
        onAppWindowPruned: (event) => void notices.push(event),
        anchor: () => ({ secret: new Uint8Array(), epoch: 1 }),
        groupID: () => 'group',
      }),
    )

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
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })
    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const first = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      epoch: 1,
      handlers: { 'chat/posted': () => {} },
    })
    await flush()

    await first.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'cursor' } })
    await flush()
    const cursor = hub.published.find((message) => message.topicID === topicID)?.sequenceID
    expect(cursor).toBeDefined()
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: first,
      handlers: { 'chat/posted': () => {} },
      onAppWindowPruned: (event) => void pruned.push(event),
    })
    hub.reattach('bob')
    await flush()
    expect(bob.appCursorStore.stored(topicID)).toBeNull()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } })
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'survivor' } })
    await flush()
    const appFrames = hub.published.filter((message) => message.topicID === topicID)
    hub.trim(topicID, appFrames[2]?.sequenceID ?? '999999999999')

    hub.reattach('bob')
    await publishCommit({
      authenticator: memoryAuthenticator(bob.mls),
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
    })
    await flush()

    expect(pruned).toHaveLength(1)
    expect(pruned[0]?.cursor).toBe(cursor)
    expect(pruned[0]?.oldest).toBe(appFrames[2]?.sequenceID)
    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
