import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { adoptJournalledBlob } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

const MEMBERS = ['alice', 'bob', 'carol']

const roomTopic = (epoch: number): string =>
  protocolTopic({
    secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
    epoch,
    protocol: 'room',
  })

type MakeRoomPeerParams = {
  hub: LogHub
  localDID: string
  recoverySecret: Uint8Array
  handlers: Record<string, unknown>
  options?: {
    epoch?: number
    members?: Array<string>
    recovery?: { timeoutMs?: number; getDelayMs?: () => number; deadlineMs?: number }
  }
}

function makeRoomPeer({
  hub,
  localDID,
  recoverySecret,
  handlers,
  options = {},
}: MakeRoomPeerParams) {
  const epoch = options.epoch ?? 1
  const crypto = createFakeCrypto({ epoch, localDID })
  const mls = createMemoryGroupMLS({
    recoverySecret,
    epoch,
    localDID,
    members: options.members ?? MEMBERS,
    onAdvance: (e) => crypto.setEpoch(e),
  })
  const journal = createMemoryCommitJournal()
  const anchorStore = createMemoryAnchorStore()
  const appCursorStore = createMemoryAppCursorStore()
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub,
    crypto,
    mls,
    journal,
    recoveryJournal: createMemoryRecoveryJournal(),
    anchorStore,
    appCursorStore,
    adoptJournalled: async (blob) => {
      adoptJournalledBlob(mls, blob)
    },
    localDID,
    protocols: { room },
    handlers: { room: handlers } as never,
    ...(options.recovery != null ? { recovery: options.recovery } : {}),
  })
  return { peer, crypto, mls, anchorStore, appCursorStore }
}

describe('the app topic is stable within a roster-change-bounded segment', () => {
  test('epochs advancing without a roster change leave the app topic put, and delivery continues', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x51)
    const bobSaw: Array<unknown> = []
    const aliceSaw: Array<unknown> = []

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
      },
    })
    const bob = makeRoomPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data),
      },
    })
    await flush()

    const genesisTopic = roomTopic(1)
    expect(alice.peer.anchorEpoch()).toBe(1)
    expect(roomTopic(alice.peer.anchorEpoch())).toBe(genesisTopic)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 1 } })
    await flush()
    expect(bobSaw).toEqual([{ n: 1 }])

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
    expect(alice.mls.epoch()).toBe(2)
    expect(bob.mls.epoch()).toBe(2)

    await bob.peer.protocol('room').dispatch('room/posted', { data: { n: 2 } })
    await flush()
    expect(aliceSaw).toEqual([{ n: 2 }])

    await publishCommit({
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 2,
      entries: ['role:dave=member'],
    })
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(bob.mls.epoch()).toBe(3)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 3 } })
    await flush()
    expect(bobSaw).toEqual([{ n: 1 }, { n: 3 }])

    expect(alice.peer.anchorEpoch()).toBe(1)
    expect(bob.peer.anchorEpoch()).toBe(1)
    expect(roomTopic(alice.peer.anchorEpoch())).toBe(genesisTopic)

    const drained = await hub.fetchTopic({ subscriberDID: 'bob', topicID: genesisTopic })
    expect(drained.messages).toHaveLength(3)
    for (const staleEpoch of [2, 3]) {
      expect(hub.subscriberCount(roomTopic(staleEpoch))).toBe(0)
    }

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a Remove rotates the app topic onto a new ID, and delivery continues across it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x52)
    const bobSaw: Array<unknown> = []
    const aliceSaw: Array<unknown> = []

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
      },
    })
    const bob = makeRoomPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data),
      },
    })
    await flush()

    const beforeTopic = roomTopic(alice.peer.anchorEpoch())

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'before' } })
    await flush()
    expect(bobSaw).toEqual([{ n: 'before' }])

    await publishCommit({
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 1,
      removes: ['carol'],
    })
    await flush()

    expect(alice.mls.leaves()).not.toContain('carol')
    expect(bob.mls.leaves()).not.toContain('carol')
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(bob.peer.anchorEpoch()).toBe(2)

    const afterTopic = roomTopic(alice.peer.anchorEpoch())
    expect(afterTopic).not.toBe(beforeTopic)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'after' } })
    await flush()
    expect(bobSaw).toEqual([{ n: 'before' }, { n: 'after' }])

    await bob.peer.protocol('room').dispatch('room/posted', { data: { n: 'reply' } })
    await flush()
    expect(aliceSaw).toEqual([{ n: 'reply' }])

    const after = await hub.fetchTopic({ subscriberDID: 'bob', topicID: afterTopic })
    expect(after.messages).toHaveLength(2)
    const before = await hub.fetchTopic({ subscriberDID: 'bob', topicID: beforeTopic })
    expect(before.messages).toHaveLength(1)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('an add-only commit rotates the app topic too, and delivery continues across it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x53)
    const bobSaw: Array<unknown> = []
    const aliceSaw: Array<unknown> = []

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
      },
    })
    const bob = makeRoomPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data),
      },
    })
    await flush()

    const beforeTopic = roomTopic(alice.peer.anchorEpoch())

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'before' } })
    await flush()
    expect(bobSaw).toEqual([{ n: 'before' }])

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, adds: ['dave'] })
    await flush()

    expect(alice.mls.leaves()).toContain('dave')
    expect(bob.mls.leaves()).toContain('dave')
    expect(alice.mls.leaves()).toContain('carol')
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(bob.peer.anchorEpoch()).toBe(2)

    const afterTopic = roomTopic(alice.peer.anchorEpoch())
    expect(afterTopic).not.toBe(beforeTopic)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'after' } })
    await flush()
    expect(bobSaw).toEqual([{ n: 'before' }, { n: 'after' }])

    await bob.peer.protocol('room').dispatch('room/posted', { data: { n: 'reply' } })
    await flush()
    expect(aliceSaw).toEqual([{ n: 'reply' }])

    const after = await hub.fetchTopic({ subscriberDID: 'bob', topicID: afterTopic })
    expect(after.messages).toHaveLength(2)
    const before = await hub.fetchTopic({ subscriberDID: 'bob', topicID: beforeTopic })
    expect(before.messages).toHaveLength(1)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})

describe('every member agrees on the anchor, including one that boots after it', () => {
  test('a member booting at a later epoch than the anchor derives the same topic and exchanges events', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x54)
    const aliceSaw: Array<unknown> = []
    const daveSaw: Array<unknown> = []

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: { 'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      options: { members: ['alice', 'bob'] },
    })
    await flush()

    expect(alice.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
    await publishCommit({
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 2,
      entries: ['role:bob=member'],
    })
    await flush()

    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 3, adds: ['dave'] })
    await flush()

    expect(alice.mls.epoch()).toBe(4)
    expect(alice.mls.leaves()).toContain('dave')
    expect(alice.peer.anchorEpoch()).toBe(4)

    const dave = makeRoomPeer({
      hub,
      localDID: 'dave',
      recoverySecret,
      handlers: { 'room/posted': (ctx: { data: unknown }) => void daveSaw.push(ctx.data) },
      options: { epoch: 4, members: ['alice', 'bob', 'dave'] },
    })
    await flush()

    expect(dave.peer.anchorEpoch()).toBe(4)
    expect(alice.peer.anchorEpoch()).toBe(4)

    const aliceTopic = roomTopic(alice.peer.anchorEpoch())
    const daveTopic = roomTopic(dave.peer.anchorEpoch())
    expect(daveTopic).toBe(aliceTopic)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'to-dave' } })
    await flush()
    expect(daveSaw).toEqual([{ n: 'to-dave' }])

    await dave.peer.protocol('room').dispatch('room/posted', { data: { n: 'from-dave' } })
    await flush()
    expect(aliceSaw).toEqual([{ n: 'from-dave' }])

    const landed = await hub.fetchTopic({ subscriberDID: 'dave', topicID: aliceTopic })
    expect(landed.messages).toHaveLength(2)

    await alice.peer.dispose()
    await dave.peer.dispose()
  })
})

describe('a rejoining member and the group agree on one app topic', () => {
  test('a rejoin rotates the anchor: the group and the rejoiner land on the same post-commit epoch', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x55)
    const aliceSaw: Array<unknown> = []
    const eveSaw: Array<unknown> = []
    const members = ['alice', 'eve']

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: { 'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data) },
      options: { members, recovery: { getDelayMs: () => 5 } },
    })
    await flush()

    const anchoredTopic = roomTopic(1)
    expect(alice.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 2 })
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1)

    hub.trim(commitTopic(recoverySecret), '999999999999')

    const eve = makeRoomPeer({
      hub,
      localDID: 'eve',
      recoverySecret,
      handlers: { 'room/posted': (ctx: { data: unknown }) => void eveSaw.push(ctx.data) },
      options: { epoch: 1, members },
    })
    await flush()

    expect(eve.mls.epoch()).toBe(1)
    expect(eve.peer.anchorEpoch()).toBe(1)
    expect(alice.mls.leaves()).toContain('eve')

    const rejoined = await eve.peer.recover()
    await flush()
    expect(rejoined.advanced).toBe(true)

    expect(alice.mls.epoch()).toBe(4)
    expect(eve.mls.epoch()).toBe(4)
    expect(alice.mls.leaves().filter((did) => did === 'eve')).toHaveLength(1)

    expect(alice.peer.anchorEpoch()).toBe(4)
    expect(eve.peer.anchorEpoch()).toBe(4)

    const aliceTopic = roomTopic(alice.peer.anchorEpoch())
    const eveTopic = roomTopic(eve.peer.anchorEpoch())
    expect(eveTopic).toBe(aliceTopic)
    expect(aliceTopic).not.toBe(anchoredTopic)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { n: 'to-eve' } })
    await flush()
    expect(eveSaw).toEqual([{ n: 'to-eve' }])

    await eve.peer.protocol('room').dispatch('room/posted', { data: { n: 'from-eve' } })
    await flush()
    expect(aliceSaw).toEqual([{ n: 'from-eve' }])

    const landed = await hub.fetchTopic({ subscriberDID: 'eve', topicID: aliceTopic })
    expect(landed.messages).toHaveLength(2)
    const abandoned = await hub.fetchTopic({ subscriberDID: 'eve', topicID: anchoredTopic })
    expect(abandoned.messages).toHaveLength(0)

    await alice.peer.dispose()
    await eve.peer.dispose()
  })
})
