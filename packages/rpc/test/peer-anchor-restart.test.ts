import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore, type MemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore, type MemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, type FakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, type MemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { adoptJournalledBlob, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

const MEMBERS = ['alice', 'bob']

type RoomPeerOptions = {
  mls?: MemoryGroupMLS
  crypto?: FakeCrypto
  anchorStore?: MemoryAnchorStore
  appCursorStore?: MemoryAppCursorStore
}

type MakeRoomPeerParams = {
  hub: LogHub
  localDID: string
  recoverySecret: Uint8Array
  handlers: Record<string, unknown>
  options?: RoomPeerOptions
}

function makeRoomPeer({
  hub,
  localDID,
  recoverySecret,
  handlers,
  options = {},
}: MakeRoomPeerParams) {
  const crypto = options.crypto ?? createFakeCrypto({ epoch: 1, localDID })
  const mls =
    options.mls ??
    createMemoryGroupMLS({
      recoverySecret,
      epoch: 1,
      localDID,
      members: MEMBERS,
      onAdvance: (e) => crypto.setEpoch(e),
    })
  const anchorStore = options.anchorStore ?? createMemoryAnchorStore()
  const appCursorStore = options.appCursorStore ?? createMemoryAppCursorStore()
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub,
    crypto,
    mls,
    journal: createMemoryCommitJournal(),
    recoveryJournal: createMemoryRecoveryJournal(),
    anchorStore,
    appCursorStore,
    adoptJournalled: async (blob) => {
      adoptJournalledBlob(mls, blob)
    },
    localDID,
    protocols: { room },
    handlers: { room: handlers } as never,
  })
  return { peer, crypto, mls, anchorStore, appCursorStore }
}

describe('the app-lane anchor survives a restart', () => {
  test('a peer restarted over a handle past the anchor restores it and stays on the group topic', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x61)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []
    const bobHandlers = { 'room/posted': (ctx: { data: unknown }) => void bobSaw.push(ctx.data) }

    const alice = makeRoomPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
      },
    })
    const bob = makeRoomPeer({ hub, localDID: 'bob', recoverySecret, handlers: bobHandlers })
    await flush()

    const { secret } = await alice.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const anchorTopic = protocolTopic({ secret, epoch: 1, protocol: 'room' })
    expect(bob.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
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
    expect(bob.peer.anchorEpoch()).toBe(1)

    await bob.peer.dispose()
    const restarted = makeRoomPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      handlers: bobHandlers,
      options: {
        mls: bob.mls,
        crypto: bob.crypto,
        anchorStore: bob.anchorStore,
        appCursorStore: bob.appCursorStore,
      },
    })
    await flush()

    expect(restarted.mls.epoch()).toBe(3)
    expect(restarted.peer.anchorEpoch()).toBe(1)

    await alice.peer.protocol('room').dispatch('room/posted', { data: { from: 'alice' } })
    await flush()
    expect(bobSaw).toEqual([{ from: 'alice' }])

    await restarted.peer.protocol('room').dispatch('room/posted', { data: { from: 'bob' } })
    await flush()
    expect(aliceSaw).toEqual([{ from: 'bob' }])

    const drained = await hub.fetchTopic({ subscriberDID: 'alice', topicID: anchorTopic })
    expect(drained.messages).toHaveLength(2)
    expect(
      hub.subscriberCount(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 3, label: APP_TOPIC_LABEL }),
          epoch: 3,
          protocol: 'room',
        }),
      ),
    ).toBe(0)

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('an empty store is first boot: the peer seeds the anchor at its initial epoch and saves it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x62)

    const alice = makeRoomPeer({ hub, localDID: 'alice', recoverySecret, handlers: {} })
    await flush()

    expect(alice.peer.anchorEpoch()).toBe(1)
    const stored = alice.anchorStore.stored()
    expect(stored?.epoch).toBe(1)
    expect(stored?.secret).toEqual(
      (await alice.crypto.exportSecret({ label: APP_TOPIC_LABEL })).secret,
    )
    expect(alice.anchorStore.saves()).toBe(1)

    await alice.peer.dispose()
  })

  test('a roster change rotates the anchor and persists it, and a restart comes back on the new one', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x63)

    const bob = makeRoomPeer({ hub, localDID: 'bob', recoverySecret, handlers: {} })
    await flush()
    expect(bob.anchorStore.stored()?.epoch).toBe(1)

    await publishCommit({
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 1,
      removes: ['alice'],
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(2)
    expect(bob.anchorStore.stored()?.epoch).toBe(2)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 2 })
    await flush()
    expect(bob.mls.epoch()).toBe(3)

    await bob.peer.dispose()
    const restarted = makeRoomPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      handlers: {},
      options: {
        mls: bob.mls,
        crypto: bob.crypto,
        anchorStore: bob.anchorStore,
        appCursorStore: bob.appCursorStore,
      },
    })
    await flush()
    expect(restarted.peer.anchorEpoch()).toBe(2)

    await restarted.peer.dispose()
  })

  test('the fixture restart carries the anchor store: a peer restarted after a rotation comes back on it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x64)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { members: ['bob', 'alice'] },
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['alice'] })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(2)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 2 })
    await flush()
    expect(bob.mls.epoch()).toBe(3)

    await bob.peer.dispose()
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob },
    })
    await flush()

    expect(restarted.peer.anchorEpoch()).toBe(2)

    await restarted.peer.dispose()
  })
})
