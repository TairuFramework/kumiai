import type { ProtocolDefinition } from '@enkaku/protocol'
import { createMemoryRecoveryJournal } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { createGroupPeer } from '../src/peer.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS, memoryEntryID } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { adoptJournalledBlob, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))

function heals(hub: DurableFakeHub, recoverySecret: Uint8Array): Array<unknown> {
  const topic = rendezvousTopic(recoverySecret)
  return hub.published.filter((m) => {
    if (m.topicID !== topic) return false
    try {
      return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
    } catch {
      return false
    }
  })
}

const fastRecovery = { timeoutMs: 100, getDelayMs: () => 5, deadlineMs: 300 }

const chat = {
  'chat/changed': { type: 'event', data: { type: 'object' } },
} as const satisfies ProtocolDefinition

type Protocols = { chat: typeof chat }

type MakeDurablePeerParams = {
  hub: DurableFakeHub
  localDID: string
  recoverySecret: Uint8Array
}

function makeDurablePeer({ hub, localDID, recoverySecret }: MakeDurablePeerParams) {
  const crypto = createFakeCrypto({ epoch: 1, localDID })
  const mls = createMemoryGroupMLS({
    recoverySecret,
    epoch: 1,
    onAdvance: (e) => crypto.setEpoch(e),
  })
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub,
    crypto,
    mls,
    journal: createMemoryCommitJournal(),
    recoveryJournal: createMemoryRecoveryJournal(),
    anchorStore: createMemoryAnchorStore(),
    appCursorStore: createMemoryAppCursorStore(),
    adoptJournalled: async (blob) => {
      adoptJournalledBlob(mls, blob)
    },
    localDID,
    protocols: { chat },
    handlers: { chat: {} } as never,
  })
  return { peer, crypto, mls }
}

describe('the commit lane across a disconnect', () => {
  test('a redelivered commit is not applied twice; a missed one is caught up by the pull', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x66)
    const bob = makeDurablePeer({ hub, localDID: 'bob', recoverySecret })
    await flush()

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()
    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.commits()).toBe(1)

    hub.redeliver('bob')
    await flush()
    expect(bob.mls.epoch()).toBe(2)
    expect(bob.mls.commits()).toBe(1)

    hub.detach('bob')
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 2 })
    await flush()
    expect(bob.mls.epoch()).toBe(2)

    hub.reattach('bob')
    hub.redeliver('bob')
    await flush()
    expect(bob.mls.epoch()).toBe(3)
    expect(bob.mls.commits()).toBe(2)

    await bob.peer.dispose()
  })

  test('a member offline for the retention window resumes by pulling, and heals from nobody', async () => {
    const hub = new DurableFakeHub()
    const rs = new Uint8Array(32).fill(0x67)
    const topicID = commitTopic(rs)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        recovery: fastRecovery,
      },
    })
    await flush()

    const first = 'role:carol=admin'
    const landed = await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret: rs,
      epoch: 1,
      entries: [first],
    })
    await flush()
    expect(bob.mls.epoch()).toBe(2)

    hub.detach('bob')
    const second = 'role:dave=admin'
    const third = 'role:erin=member'
    const fourth = 'role:dave=member'
    const backlog = await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret: rs,
      epoch: 2,
      entries: [second],
      ledgerBefore: [first],
    })
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret: rs,
      epoch: 3,
      entries: [third],
      ledgerBefore: [first, second],
    })
    const tip = await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret: rs,
      epoch: 4,
      entries: [fourth],
      ledgerBefore: [first, second, third],
    })
    await flush()
    expect(bob.mls.epoch()).toBe(2)

    hub.trim(topicID, backlog.sequenceID)
    expect(hub.oldest(topicID)).toBe(backlog.sequenceID)
    expect(landed.sequenceID < backlog.sequenceID).toBe(true)
    expect(hub.head(topicID)).toBe(tip.sequenceID)

    hub.reattach('bob')
    hub.redeliver('bob')
    await flush(120)

    expect(bob.mls.commits()).toBe(4)
    expect(bob.mls.epoch()).toBe(5)
    expect(bob.mls.ledgerIDs()).toEqual([first, second, third, fourth].map(memoryEntryID))
    expect(bob.mls.fold().get('role:dave')).toBe('member')

    expect(heals(hub, rs)).toHaveLength(0)

    await bob.peer.dispose()
  })
})
