import { BroadcastClient, encodeEventFrame } from '@kumiai/broadcast'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore, type MemoryAnchorStore } from './fixtures/anchor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import {
  buildInviteCommit,
  buildRemoveCommit,
  buildReplaceCommit,
  makeMLSPeer,
} from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

const MEMBERS = ['alice', 'bob', 'carol']

const chatTopic = (epoch: number): string =>
  protocolTopic({
    secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
    epoch,
    protocol: 'chat',
  })

describe('the member that authors a roster change rotates with the members that apply it', () => {
  test('a Remove this peer authors lands it on the anchor every applying member reaches', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x91)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data) },
      },
    })
    await flush()
    expect(alice.peer.anchorEpoch()).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(1)

    await alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'carol' }) })
    await flush()

    expect(alice.mls.leaves()).not.toContain('carol')
    expect(bob.mls.leaves()).not.toContain('carol')
    expect(alice.mls.epoch()).toBe(2)
    expect(bob.mls.epoch()).toBe(2)

    expect(bob.peer.anchorEpoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(alice.anchorStore.stored()?.epoch).toBe(2)

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
    await flush()
    expect(bobSaw).toEqual([{ text: 'after' }])

    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'reply' } })
    await flush()
    expect(aliceSaw).toEqual([{ text: 'reply' }])

    const landed = await hub.fetchTopic({ subscriberDID: 'bob', topicID: chatTopic(2) })
    expect(landed.messages).toHaveLength(2)
    const abandoned = await hub.fetchTopic({ subscriberDID: 'bob', topicID: chatTopic(1) })
    expect(abandoned.messages).toHaveLength(0)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('an Add this peer authors lands it on the anchor every applying member reaches', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x92)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data) },
      },
    })
    await flush()

    await alice.peer.commit({ build: buildInviteCommit({ member: alice, inviteeDID: 'dave' }) })
    await flush()

    expect(alice.welcomes).toEqual(['dave'])
    expect(alice.mls.leaves()).toContain('dave')
    expect(bob.mls.leaves()).toContain('dave')

    expect(bob.peer.anchorEpoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(alice.anchorStore.stored()?.epoch).toBe(2)

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
    await flush()
    expect(bobSaw).toEqual([{ text: 'after' }])

    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'reply' } })
    await flush()
    expect(aliceSaw).toEqual([{ text: 'reply' }])

    const landed = await hub.fetchTopic({ subscriberDID: 'bob', topicID: chatTopic(2) })
    expect(landed.messages).toHaveLength(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})

describe('a same-DID leaf replacement rotates the anchor its Welcome joiner seeds from', () => {
  test('the author, an applying member and the re-added member meet on one anchor', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x96)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []
    const carolSaw: Array<unknown> = []

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data) },
      },
    })
    await flush()

    await alice.peer.commit({ build: buildReplaceCommit({ member: alice, inviteeDID: 'carol' }) })
    await flush()

    expect(alice.welcomes).toEqual(['carol'])
    expect(alice.mls.leaves()).toEqual(MEMBERS)
    expect(bob.mls.leaves()).toEqual(MEMBERS)
    expect(alice.mls.epoch()).toBe(2)
    expect(bob.mls.epoch()).toBe(2)

    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret,
      options: {
        epoch: 2,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void carolSaw.push(ctx.data) },
      },
    })
    await flush()

    expect(carol.peer.anchorEpoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(alice.anchorStore.stored()?.epoch).toBe(2)
    expect(bob.peer.anchorEpoch()).toBe(2)

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'welcome back' } })
    await flush()
    expect(carolSaw).toEqual([{ text: 'welcome back' }])
    expect(bobSaw).toEqual([{ text: 'welcome back' }])

    await carol.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'here' } })
    await flush()
    expect(aliceSaw).toEqual([{ text: 'here' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})

describe('a peer that adopts a journalled roster change reads its backlog and rotates', () => {
  test('the adopt reads the epoch it leaves and takes the anchor the roster change moved', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x93)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS, handlers },
    })
    await flush()

    const build = buildRemoveCommit({ member: bob, victimDID: 'carol' })
    await expect(
      bob.peer.commit({
        build: async () => ({
          ...(await build()),
          onAccepted: async () => {
            throw new Error('the process died here')
          },
        }),
      }),
    ).rejects.toThrow('the process died here')
    expect(bob.mls.epoch()).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(1)
    expect(bob.journal.slot()?.acceptedAs).toBeDefined()

    await bob.peer.dispose()
    hub.detach('bob')

    const alice = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    await hub.publish({
      senderDID: 'alice',
      topicID: chatTopic(1),
      retain: 'log',
      payload: await alice.wrap({
        bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'while he was gone' } }),
        aad: encodeAppAAD({ topicID: chatTopic(1), intent: 'log' }),
      }),
    })

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.mls.leaves()).not.toContain('carol')
    expect(seen).toEqual([{ text: 'while he was gone' }])
    expect(restarted.peer.anchorEpoch()).toBe(2)
    expect(restarted.journal.slot()).toBeNull()

    await restarted.peer.dispose()
  })
})

describe('an ephemeral dispatch lands on the segment that contains its seal epoch', () => {
  test('an ephemeral dispatch racing a rotation is published to the segment it is sealed under', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x95)

    let raceTheRotation: (() => Promise<void>) | null = null
    const written = createMemoryAnchorStore()
    const anchorStore: MemoryAnchorStore = {
      ...written,
      save: async (next) => {
        await written.save(next)
        if (next.pending != null) return
        const race = raceTheRotation
        raceTheRotation = null
        await race?.()
      },
    }

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        anchorStore,
      },
    })
    await flush()

    raceTheRotation = async () => {
      await alice.peer.protocol('chat').dispatch('chat/changed', { data: { text: 'mid-rotation' } })
    }
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()

    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(raceTheRotation).toBeNull()

    const onChat = hub.published.filter(
      (message) => message.topicID === chatTopic(1) || message.topicID === chatTopic(2),
    )
    expect(onChat.map((message) => message.topicID)).toEqual([chatTopic(2)])

    await alice.peer.dispose()
  })
})

describe('a logged dispatch lands on the segment that contains its seal epoch', () => {
  test('a dispatch racing a rotation is published where the rotated member can read it', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x94)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    let raceTheRotation: (() => Promise<void>) | null = null
    const written = createMemoryAnchorStore()
    const anchorStore: MemoryAnchorStore = {
      ...written,
      save: async (next) => {
        await written.save(next)
        if (next.pending != null) return
        const race = raceTheRotation
        raceTheRotation = null
        await race?.()
      },
    }

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        anchorStore,
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS, handlers },
    })
    await flush()

    await bob.peer.dispose()
    hub.detach('bob')

    raceTheRotation = async () => {
      await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'mid-rotation' } })
    }
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()

    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(raceTheRotation).toBeNull()

    await vi.waitFor(async () => {
      const landed = await hub.fetchTopic({ subscriberDID: 'alice', topicID: chatTopic(2) })
      expect(landed.messages).toHaveLength(1)
    })
    const abandoned = await hub.fetchTopic({ subscriberDID: 'alice', topicID: chatTopic(1) })
    expect(abandoned.messages).toHaveLength(0)

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await vi.waitFor(() => expect(seen).toEqual([{ text: 'mid-rotation' }]))

    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.peer.anchorEpoch()).toBe(2)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})

describe('a failed epoch teardown still leaves a lane at the new anchor', () => {
  test('a received commit whose teardown rejects still builds the new segment', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x9a)
    const aliceSaw: Array<unknown> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    await flush()

    let rejected = 0
    const spy = vi.spyOn(BroadcastClient.prototype, 'dispose').mockImplementation(() => {
      rejected += 1
      return Promise.reject(new Error('client dispose failed'))
    })
    try {
      await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
      await flush()
    } finally {
      spy.mockRestore()
    }
    expect(rejected).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(bob.peer.anchorEpoch()).toBe(2)

    await bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'after' } })
    await flush()
    expect(aliceSaw).toEqual([{ text: 'after' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
