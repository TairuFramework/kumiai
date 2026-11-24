import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemorySourceWire } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { describe, expect, test, vi } from 'vitest'

import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { memoryApplicationPorts } from './fixtures/app-publication.js'
import { publishCommit } from './fixtures/commits.js'
import { createDurableTestCrypto, createTestCompletion } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS, memoryAuthenticator } from './fixtures/memory-group-mls.js'
import { openedDeliveryContext } from './fixtures/opened-delivery.js'
import { memoryOperationHost } from './fixtures/peer.js'
import { createVersionedGroupPeer as createGroupPeer } from './fixtures/versioned-peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

/**
 * A removed member keeps the recovery secret for life and every topic ID it ever derived — the
 * group cannot take any of that back, and never tries to. It is the PER-EPOCH secret it cannot
 * follow: the rotation the removal forces re-derives the app topic from the secret exported at
 * the post-removal epoch, an epoch the removed member's handle can never reach. That is the whole
 * of what cuts it off, and it is load-bearing in one exact place — the anchor must be sealed from
 * `exportSecret()`. An anchor sealed from the recovery secret would rotate onto a topic the
 * removed member derives from what it still holds plus an epoch NUMBER, and epoch numbers are
 * counters: it would walk straight back on.
 *
 * So the topic ID is the assertion, not the delivery. The removed member's own peer is silent
 * either way — it is stranded at its last epoch and derives its own topic whatever the anchor is
 * sealed from — and silence proves nothing about what it could reach if it tried. What proves it
 * is that NOTHING she holds names the topic the group moved to.
 *
 * The group's topic is read from a member's own anchor store rather than recomputed here, so the
 * comparison follows the lane to wherever it actually sealed the anchor from.
 *
 * WHAT THIS CANNOT SAY, and must not be read as saying: that the removed member cannot GET the
 * post-removal epoch secret. That is MLS's forward secrecy and it lives in the handle, not here —
 * the fake's per-epoch secret is a reversible mix of a shared base (see `fakeEpochSecret`), so in
 * this test's own crypto she can compute epoch 2's secret and with it the group's topic. Handing
 * that secret to the loop below turns it red, which is the honest measure of what the loop proves:
 * that the anchor is sealed from `exportSecret()` and not from the lifelong recovery secret, so
 * the wiring puts the topic BEHIND forward secrecy. Whether forward secrecy then holds is the
 * handle's answer, and `GroupCrypto` has no implementation in this repo to ask it of.
 */
const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

const MEMBERS = ['alice', 'bob', 'carol']

function makeRoomPeer(
  hub: LogHub,
  localDID: string,
  recoverySecret: Uint8Array,
  handlers: Record<string, unknown>,
) {
  const crypto = createDurableTestCrypto({ epoch: 1, localDID })
  const mls = createMemoryGroupMLS({
    durableClock: crypto.durableClock,
    recoverySecret,
    epoch: 1,
    localDID,
    members: MEMBERS,
    onAdvance: (e) => crypto.setEpoch(e),
  })
  const anchorStore = createMemoryAnchorStore({ backing: mls.anchorStore() })
  const appCursorStore = createMemoryAppCursorStore()
  const application = memoryApplicationPorts(mls, crypto)
  const peer = createGroupPeer<Protocols>({
    sourceWire: createMemorySourceWire(),
    openedDeliveryContext,
    completion: createTestCompletion(mls.control().key, crypto.pending),
    ...application,
    appOutboxLimit: 128,
    hub,
    crypto,
    mls,
    anchorStore,
    appCursorStore,
    ...memoryOperationHost(mls),
    localDID,
    protocols: { room },
    handlers: { room: handlers } as never,
  })
  return {
    peer,
    crypto,
    mls,
    appOutbox: application.appOutbox,
    control: mls.control(),
    anchorStore,
    appCursorStore,
  }
}

describe('the rotation puts the group on a topic only the post-removal epoch secret names', () => {
  test('the lifelong recovery secret does not derive the new topic, and nothing reaches her', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x71)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []
    const carolSaw: Array<unknown> = []

    const alice = makeRoomPeer(hub, 'alice', recoverySecret, {
      'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
    })
    const bob = makeRoomPeer(hub, 'bob', recoverySecret, {
      'room/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data),
    })
    const carol = makeRoomPeer(hub, 'carol', recoverySecret, {
      'room/posted': (ctx: { data: unknown }) => void carolSaw.push(ctx.data),
    })
    await flush()

    // Carol is a member, and her handlers are really wired: she hears the group before she is
    // removed. Without this her silence afterwards would be indistinguishable from a peer that
    // was never listening at all.
    await alice.peer
      .protocol('room')
      .dispatch('room/posted', { data: { said: 'while carol is here' } })
    await vi.waitFor(() => expect(carolSaw).toEqual([{ said: 'while carol is here' }]))

    // What Carol keeps, and keeps forever: the epoch-independent recovery secret, the per-epoch
    // secret of the last epoch her handle holds, and the topic she was on.
    const carolRecoverySecret = await carol.mls.exportRecoverySecret()
    const { secret: carolEpochSecret } = await carol.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const carolTopic = protocolTopic({
      secret: carolEpochSecret,
      epoch: carol.peer.anchorEpoch(),
      protocol: 'room',
    })

    // The eviction. An admin off-stage commits it; every member that can apply it rotates.
    await publishCommit({
      authenticator: memoryAuthenticator(carol.mls),
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 1,
      removes: ['carol'],
    })
    await vi.waitFor(async () => {
      expect(alice.mls.leaves()).not.toContain('carol')
      expect(bob.mls.leaves()).not.toContain('carol')
      expect(alice.peer.anchorEpoch()).toBe(2)
      expect(bob.peer.anchorEpoch()).toBe(2)
      // Carol's handle never advanced: the commit that removes a member excludes it from its own
      // path, so there is nothing in it for her to derive epoch 2 from. She is left at 1, holding
      // her stale view of a group that has moved.
      expect((await carol.mls.readEvidence()).terminal).toBe(true)
      expect((await carol.control.load()).applied).toMatchObject([{ epoch: 1, removed: true }])
    })
    expect(carol.mls.epoch()).toBe(1)
    expect(carol.peer.anchorEpoch()).toBe(1)

    // The group's topic, taken from the anchor the lane actually sealed — whatever it sealed it
    // from. The rotation moved it off the one Carol is on.
    const anchor = alice.anchorStore.stored()
    if (anchor == null) throw new Error('alice anchored nothing')
    const groupTopic = protocolTopic({
      secret: anchor.secret,
      epoch: anchor.epoch,
      protocol: 'room',
    })
    expect(groupTopic).not.toBe(carolTopic)
    expect(bob.anchorStore.stored()?.secret).toEqual(anchor.secret)

    await alice.peer
      .protocol('room')
      .dispatch('room/posted', { data: { said: 'after the eviction' } })
    await flush()
    await bob.peer.protocol('room').dispatch('room/posted', { data: { said: 'and again' } })
    await flush()

    // The two remaining members go on hearing each other, in plaintext, across the rotation.
    await vi.waitFor(() => {
      expect(bobSaw).toEqual([{ said: 'while carol is here' }, { said: 'after the eviction' }])
      expect(aliceSaw).toEqual([{ said: 'and again' }])
    })
    // Carol heard neither. Her handlers are the same ones that took the first event.
    expect(carolSaw).toEqual([{ said: 'while carol is here' }])

    // THE ASSERTION, and it is about where the anchor is sealed FROM. Both secrets are tried
    // against every epoch number Carol can name — and they are counters, so she can name all of
    // them, including the one the group is at. The recovery secret is the load-bearing one: it is
    // hers for life, and an anchor sealed from it would put the group's topic one counter away.
    const held = [
      ['the recovery secret, hers for life', carolRecoverySecret],
      ['the per-epoch secret of the last epoch she holds', carolEpochSecret],
    ] as const
    for (const [what, secret] of held) {
      for (let epoch = 0; epoch <= 6; epoch++) {
        expect(
          protocolTopic({ secret, epoch, protocol: 'room' }),
          `carol derives the group's topic from ${what}, at epoch ${epoch}`,
        ).not.toBe(groupTopic)
      }
    }

    // And the topic is where the frames are, so it is not an unused derivation being compared:
    // both post-eviction events are on it, retained and readable by a member.
    const landed = await hub.fetchTopic({ subscriberDID: 'bob', topicID: groupTopic })
    expect(landed.messages).toHaveLength(2)
    // Carol's own topic never received them. She is subscribed to it, listening, and it holds
    // only the event from when she was a member.
    const hers = await hub.fetchTopic({ subscriberDID: 'carol', topicID: carolTopic })
    expect(hers.messages).toHaveLength(1)
    // She is not a subscriber of the group's topic either, and could not have become one: she
    // has no way to name it.
    expect(hub.subscriberCount(groupTopic)).toBe(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})

test.each([false, true])(
  'terminal commits before saved handlers drain without new source effects (certified=%s)',
  async (certified) => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(91)
    const entered = defer<void>()
    const release = defer<void>()
    const finalised = defer<void>()
    const alice = makeRoomPeer(hub, 'alice', secret, { 'room/posted': async () => {} })
    const bob = makeRoomPeer(hub, 'bob', secret, {
      'room/posted': async () => {
        entered.resolve()
        await release.promise
      },
    })
    try {
      await Promise.all([alice.peer.replay(), bob.peer.replay()])
      await alice.peer.protocol('room').dispatch('room/posted', { data: { saved: true } })
      await entered.promise
      const outbox = bob.appOutbox
      const remove = outbox.remove.bind(outbox)
      const removals = vi.spyOn(outbox, 'remove').mockImplementation(async (...args) => {
        try {
          // Keep the certified row owed without an indefinitely active clock writer.
          if (certified) throw new Error('Certified settlement refused before persistence')
          return await remove(...args)
        } finally {
          finalised.resolve()
        }
      })
      const clearing = vi.spyOn(outbox, 'clear')
      await bob.peer.protocol('room').dispatch('room/posted', { data: { retained: true } })
      const certifiedOccurrence: { value: Awaited<ReturnType<typeof outbox.loadSettlement>> } = {
        value: null,
      }
      if (certified) {
        await vi.waitFor(async () => {
          certifiedOccurrence.value = await outbox.loadSettlement(0)
          expect(certifiedOccurrence.value).not.toBeNull()
          expect(removals).toHaveBeenCalled()
        })
      }
      await publishCommit({
        authenticator: memoryAuthenticator(bob.mls),
        hub,
        senderDID: 'admin',
        recoverySecret: secret,
        epoch: 1,
        removes: ['bob'],
      })
      await vi.waitFor(async () => expect((await bob.mls.readEvidence()).terminal).toBe(true))
      expect((await bob.control.load()).applied).toMatchObject([{ epoch: 1, removed: true }])
      expect(bob.mls.epoch(), 'removal commits without advancing the source epoch').toBe(1)
      if (certified) {
        await finalised.promise
      }
      removals.mockClear()
      const starts = bob.crypto.starts
      const fetch = vi.spyOn(hub, 'fetchTopic')
      const publish = vi.spyOn(hub, 'publish')
      await bob.peer.outcomes()
      await new Promise((resolve) => setTimeout(resolve, 1200))
      expect(await outbox.list(), 'clearing waits for the paused handler').toHaveLength(1)
      expect(removals, 'terminal certified settlement waits for drain').not.toHaveBeenCalled()
      expect(clearing, 'clearing transaction waits for drain').not.toHaveBeenCalled()
      expect(await bob.crypto.pending?.list()).toHaveLength(1)
      expect(bob.crypto.starts, 'terminal completion starts no source crypto').toEqual(starts)
      expect(fetch).not.toHaveBeenCalled()
      expect(publish).not.toHaveBeenCalled()
      release.resolve()
      await bob.peer.drainOpened()
      await vi.waitFor(async () => expect(await outbox.list()).toEqual([]))
      expect(clearing, 'terminal rows share the clearing transaction').toHaveBeenCalledOnce()
      if (certified) {
        expect(
          removals,
          'certified row settles in clear rather than a separate removal',
        ).not.toHaveBeenCalled()
        expect(await outbox.events()).toContainEqual(
          expect.objectContaining({
            kind: 'published',
            occurrence: expect.objectContaining({
              position: certifiedOccurrence.value?.sequenceID,
              topicID: certifiedOccurrence.value?.topicID,
            }),
          }),
        )
      }
    } finally {
      release.resolve()
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
      await Promise.all([alice.peer.drained(), bob.peer.drained()])
    }
  },
)
