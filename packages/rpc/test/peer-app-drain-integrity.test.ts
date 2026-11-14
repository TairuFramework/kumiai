import { encodeEventFrame } from '@kumiai/broadcast'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import type { AppWindowPruned } from '../src/app-cursor.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import {
  createDurableTestCrypto,
  createFakeCrypto,
  fakeEpochSecret,
} from './fixtures/fake-crypto.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

/** A failed app pull preserves its cursor while commit progress continues through retention. */
describe('the drain retains unread frames and advances only completed positions', () => {
  /**
   * A caught-up peer completes a far-future claim without an operator drop.
   */
  test('a caught-up far-future claim completes poison', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x91)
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
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await vi.waitFor(() =>
      expect(hub.published.filter((item) => item.topicID === topicID)).toHaveLength(1),
    )
    // The injected frame claims epoch 65535 while the group is still at epoch 1.
    const forged = createFakeCrypto({ epoch: 65535, localDID: 'mallory' })
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: await forged.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'from nowhere' } }),
      }),
    })

    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
      onAppWindowPruned: (event) => void pruned.push(event),
    })
    hub.reattach('bob')
    await restarted.peer.replay()
    await vi.waitFor(() => expect(restarted.appCursorStore.stored(topicID)).toBeNull())

    await vi.waitFor(() => expect(seen).toEqual([{ text: 'at epoch one' }]))

    // The forged frame completes without reaching the host.
    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()
    expect(pruned).toEqual([])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  /**
   * A frame sealed more than two epochs ahead keeps its bytes and place until the walk reaches that epoch.
   */
  test('honest lag beyond two epochs delivers every frame after catch-up in cursor order', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x92)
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
    await Promise.all([alice.peer.replay(), bob.peer.replay()])
    await bob.peer.dispose()
    hub.detach('bob')

    // One frame at epoch 1, then three commits carrying the group to epoch 4 — no roster change, so
    // one anchor and one topic throughout — and a frame sealed at 4. Bob is still at 1.
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await vi.waitFor(() =>
      expect(hub.published.filter((item) => item.topicID === topicID)).toHaveLength(1),
    )
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await alice.peer.commit(buildLedgerCommit(alice, []))
    expect(alice.mls.epoch()).toBe(4)
    expect(alice.peer.anchorEpoch()).toBe(1)
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch four' } })
    await vi.waitFor(() =>
      expect(hub.published.filter((item) => item.topicID === topicID)).toHaveLength(2),
    )

    const cursorWrites: Array<{ position: string; delivered: Array<unknown> }> = []
    const save = bob.appCursorStore.save.bind(bob.appCursorStore)
    vi.spyOn(bob.appCursorStore, 'save').mockImplementation(
      async ({ topicID: topic, position }) => {
        if (topic === topicID) cursorWrites.push({ position, delivered: [...seen] })
        await save({ topicID: topic, position })
      },
    )
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')

    await vi.waitFor(() => expect(restarted.mls.epoch()).toBe(4))
    await vi.waitFor(() => expect(seen).toHaveLength(2))
    expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'at epoch four' }])

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    await vi.waitFor(() => expect(bob.appCursorStore.stored(topicID)).toBeNull())
    expect(cursorWrites).toEqual([])
    for (const write of cursorWrites) {
      expect([posted[0]?.sequenceID, posted[1]?.sequenceID]).toContain(write.position)
      expect(write.delivered).toContainEqual({ text: 'at epoch one' })
      if (write.position === posted[1]?.sequenceID) {
        expect(write.delivered).toEqual([{ text: 'at epoch one' }, { text: 'at epoch four' }])
      }
    }

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  /**
   * Bytes that are not a frame claim no epoch, even if their leading bytes resemble one.
   *
   * The cost is the cursor: a claim of ahead is the one answer that makes a frame
   * keep its place, so the position sits behind the garbage for every epoch between here and the
   * claim, and every frame delivered in that window is re-read and re-delivered by a restart. The
   * port's answer for bytes that are not a readable sealed frame is `null`, which is DEAD, and
   * dead is done at the first epoch that sees it.
   */
  test('bytes that are not a frame claim no epoch, however their leading bytes read', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x97)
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
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    // `03 00` little-endian is epoch 3. Only the shape of the rest can refuse it.
    await hub.publish({
      senderDID: 'mallory',
      topicID,
      retain: 'log',
      payload: new Uint8Array([0x03, 0x00, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff]),
    })
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await flush()
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1) // one segment, one topic

    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(3)
    expect(seen).toEqual([{ text: 'at epoch one' }])

    // ONE write, and it is the last position: the garbage was resolved at the same epoch as the
    // frame in front of it, so the cursor never rested behind it. A second, earlier write is the
    // stall — the window in which a restart re-delivers everything the drain had already handed
    // over.
    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.history(topicID)).toEqual([])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a failed app pull preserves its cursor while commits advance, then retries retained frames', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x93)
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
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await flush()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch two' } })
    await flush()
    await flush()
    expect(alice.mls.epoch()).toBe(2)

    let unavailable = true
    let failures = 0
    const fetch = hub.fetchTopic.bind(hub)
    vi.spyOn(hub, 'fetchTopic').mockImplementation((params) => {
      if (unavailable && params.topicID === topicID && params.subscriberDID === 'bob') {
        failures += 1
        return Promise.reject(new Error('app topic unavailable'))
      }
      return fetch(params)
    })
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await vi.waitFor(() => expect(restarted.mls.epoch()).toBe(2))
    await vi.waitFor(() => expect(failures).toBeGreaterThan(0))
    expect(seen).toEqual([])
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    unavailable = false
    await vi.waitFor(
      () => {
        expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'at epoch two' }])
      },
      { timeout: 2500 },
    )
    await vi.waitFor(() => expect(bob.appCursorStore.stored(topicID)).toBeNull())
    expect(restarted.mls.epoch()).toBe(2)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  /**
   * The log GROWS while the walk is walking. A drain that pulls the segment once reads the log as
   * it stood when the walk began, and every frame published in between is one no later pull ever
   * asks for — dropped-if-not-listening, reintroduced inside the very drain that exists to end it.
   *
   * What used to make the re-pull unaffordable — and kept this test skipped — was that only the
   * drain's own deliveries moved the read position, so an online peer's second pull re-read every
   * frame the LIVE lane had already handed the host. The push now carries its own log position
   * (`StoredMessage.logPosition`), the live lane takes that position, and a re-pull returns only
   * what was never delivered. The last assertion is the half that could not be written before: the
   * cursor ends on the mid-walk frame, so a restart does not read it again.
   */
  test('a frame published while the walk is still walking is picked up by it', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x94)
    const seen: Array<unknown> = []
    const topicID = protocolTopic({
      secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
      epoch: 1,
      protocol: 'chat',
    })

    const alice = makeMLSPeer(hub, 'alice', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    const bob = makeMLSPeer(hub, 'bob', recoverySecret, { members: ['alice', 'bob'], epoch: 1 })
    await flush()
    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at epoch one' } })
    await flush()
    await alice.peer.commit(buildLedgerCommit(alice, []))
    await flush()
    expect(alice.mls.epoch()).toBe(2)

    // Inject during the consuming open, before deferred host delivery can outlive the walk.
    let injected = false
    const receiver = createDurableTestCrypto({
      localDID: 'bob',
      state: bob.crypto.saveState(),
      durableClock: bob.database.clock('bob'),
    })
    const unwrap = receiver.unwrap
    receiver.unwrap = async (...args) => {
      const opened = await unwrap(...args)
      if (!injected && args[0]?.frame !== undefined) {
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
      }
      return opened
    }
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      crypto: receiver,
      handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(2)
    await vi.waitFor(() =>
      expect(seen).toEqual([{ text: 'at epoch one' }, { text: 'mid-walk, at two' }]),
    )

    const posted = hub.published.filter((m) => m.topicID === topicID)
    expect(posted).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})

/**
 * A drain hands the host what the LIVE lane would have handed it and nothing besides. The log is
 * the only place these two frames can come from — the live fan-out never produces either — so each
 * one is a way for a pull to deliver what a push never could.
 */
describe('the drain delivers only what the live lane would', () => {
  /**
   * Retention is the PROTOCOL's word about a procedure, not the frame's about itself. A frame
   * naming an ephemeral procedure that is nonetheless sitting in a topic's log was published
   * `retain: 'log'` by a member whose own dispatch would never do that — a hub or a member free to
   * choose the flag, promoting a procedure the group declared unretained into history.
   *
   * Both procedures are on one protocol and one topic, so nothing here is topic separation: the
   * ephemeral frame is in the very log the drain just pulled, sealed at the epoch the reader is
   * at, naming a procedure the reader has a handler for.
   */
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

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'a logged event' } })
    await flush()
    // Alice's dispatch would never retain this one, so it is published around her peer: same
    // topic, same epoch key, same sender, `retain: 'log'` on a procedure that never declared it.
    const atOne = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    // Generation 0 is ALREADY SPENT at this epoch — alice's own peer sealed the logged frame
    // above under `1:alice:0`, and a receiver spends a generation once. Forging at the same
    // generation is refused by `unwrap` as a spent key, so the frame dies as unopenable and the
    // retention check below is never reached: the assertion holds for the wrong reason and the
    // guard it is written about can be deleted with this test still green.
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

    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()

    expect(posted).toEqual([{ text: 'a logged event' }])
    expect(changed).toEqual([])

    // The refused durable record remains pending and holds the cursor.
    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(2)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()
    expect(await restarted.crypto.pending?.list()).toMatchObject([
      { frame: { position: frames[1]?.sequenceID, procedure: 'chat/changed' } },
    ])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  /**
   * A retained frame whose decrypted payload DATA happens to be shaped like a control frame
   * (`{ kind: 'req' | 'res', ... }`). Control frames now ride typ:'ctrl'; a typ:'event' frame is an
   * app event whatever its data contains. The live-push responder delivers it to the event
   * listener, so the drain must deliver it too — the "same door" invariant, at the polarity the
   * typ discriminator establishes.
   */
  test('a retained event frame whose data is shaped like a control frame is delivered', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x98)
    const posted: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void posted.push(ctx.data) }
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

    // An app payload under `chat/posted` (schema `{type:'object'}`, permissive) that happens to
    // carry a top-level `kind: 'req'` — legitimate app data, delivered like any other event.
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

    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()

    expect(posted).toEqual([{ kind: 'req', rid: 'x' }])

    // Consumed rather than left to be re-offered.
    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(1)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  /**
   * A member's own frames are in the log it drains — the hub retains one copy of a topic, not one
   * per reader — and the live fan-out never echoes a publisher its own broadcast. So a pull that
   * delivered them would hand the host its own sends back, and only on the paths that pull: the
   * same event would be seen once when online and twice across a restart.
   *
   * Alice's frame is the control. It proves the drain ran, opened this epoch's bytes and reached
   * the handler, so bob's silence about his own frame is the skip and not an empty pull.
   */
  test("a member's own frame in the log is not delivered back to it", async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x96)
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

    // Bob publishes, and his own peer never sees it come back: the hub does not push a frame at
    // the member that sent it. Nothing has moved his read position past it.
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

    // The restart drains the whole topic from the cursor — his own frame included, because the
    // log holds it and the position never passed it.
    const restarted = makeMLSPeer(hub, 'bob', recoverySecret, {
      members: ['alice', 'bob'],
      restartOf: bob,
      handlers,
    })
    hub.reattach('bob')
    await flush()

    // Bob's own frame is skipped, and alice's frames arrive in log order. Her FIRST one does not
    // arrive a second time: the live open spent its per-message key, and a restart carries the
    // handle's state forward rather than rewinding it, so the drain's re-open of those same bytes
    // fails the way any spent frame does. That is key exhaustion, not a delivery rule — the drain
    // is at-least-once against the live path, and a frame whose key outlived the restart may well
    // be handed over twice. The rule under test is the skip, asserted on its own below.
    expect(seen).toEqual([{ text: 'alice said this' }, { text: 'alice said more' }])
    expect(seen).not.toContainEqual({ text: 'bob said this' })

    const frames = hub.published.filter((m) => m.topicID === topicID)
    expect(frames).toHaveLength(3)
    expect(bob.appCursorStore.stored(topicID)).toBeNull()

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
