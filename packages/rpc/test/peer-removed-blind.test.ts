import type { LogHub } from '@kumiai/hub-tunnel'
import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { APP_TOPIC_LABEL, protocolTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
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

type MakeRoomPeerParams = {
  hub: LogHub
  localDID: string
  recoverySecret: Uint8Array
  handlers: Record<string, unknown>
}

function makeRoomPeer({ hub, localDID, recoverySecret, handlers }: MakeRoomPeerParams) {
  const crypto = createFakeCrypto({ epoch: 1, localDID })
  const mls = createMemoryGroupMLS({
    recoverySecret,
    epoch: 1,
    localDID,
    members: MEMBERS,
    onAdvance: (e) => crypto.setEpoch(e),
  })
  const anchorStore = createMemoryAnchorStore()
  const appCursorStore = createMemoryAppCursorStore()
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

describe('the rotation puts the group on a topic only the post-removal epoch secret names', () => {
  test('the lifelong recovery secret does not derive the new topic, and nothing reaches her', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x71)
    const aliceSaw: Array<unknown> = []
    const bobSaw: Array<unknown> = []
    const carolSaw: Array<unknown> = []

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
    const carol = makeRoomPeer({
      hub,
      localDID: 'carol',
      recoverySecret,
      handlers: {
        'room/posted': (ctx: { data: unknown }) => void carolSaw.push(ctx.data),
      },
    })
    await flush()

    await alice.peer
      .protocol('room')
      .dispatch('room/posted', { data: { said: 'while carol is here' } })
    await flush()
    expect(carolSaw).toEqual([{ said: 'while carol is here' }])

    const carolRecoverySecret = await carol.mls.exportRecoverySecret()
    const { secret: carolEpochSecret } = await carol.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const carolTopic = protocolTopic({
      secret: carolEpochSecret,
      epoch: carol.peer.anchorEpoch(),
      protocol: 'room',
    })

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
    expect(carol.mls.epoch()).toBe(1)
    expect(carol.peer.anchorEpoch()).toBe(1)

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

    expect(bobSaw).toEqual([{ said: 'while carol is here' }, { said: 'after the eviction' }])
    expect(aliceSaw).toEqual([{ said: 'and again' }])
    expect(carolSaw).toEqual([{ said: 'while carol is here' }])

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

    const landed = await hub.fetchTopic({ subscriberDID: 'bob', topicID: groupTopic })
    expect(landed.messages).toHaveLength(2)
    const hers = await hub.fetchTopic({ subscriberDID: 'carol', topicID: carolTopic })
    expect(hers.messages).toHaveLength(1)
    expect(hub.subscriberCount(groupTopic)).toBe(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})
