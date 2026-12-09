import { FakeHub } from '@kumiai/rpc-testing'
import { equalBytes } from '@sozai/bytes'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { encodeMemoryCommit, memoryEntryID } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))

function asksOnTheWire(hub: FakeHub, recoverySecret: Uint8Array): Array<string> {
  return hub.published.flatMap((m) =>
    m.topicID === commitTopic(recoverySecret) ? [] : [`${m.senderDID} -> ${m.topicID}`],
  )
}

function leakedBody(hub: FakeHub, token: string): boolean {
  const needle = fromUTF(token)
  return hub.published.some((m) => {
    const hay = m.payload
    for (let i = 0; i + needle.length <= hay.length; i++) {
      if (equalBytes(hay.subarray(i, i + needle.length), needle)) return true
    }
    return false
  })
}

describe('the bodies ride the commit', () => {
  test('a member that has never seen a body applies the commit that enacts it, first time, with no gather', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x21)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    const carol = makeMLSPeer({ hub, localDID: 'carol', recoverySecret })
    await flush()

    const token = 'signed-token: carol is an admin'
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) })
    await flush()

    const entryID = memoryEntryID(token)
    expect(carol.mls.ledgerIDs()).toEqual([entryID])
    expect(carol.mls.epoch()).toBe(2)
    expect(bob.mls.ledgerIDs()).toEqual([entryID])
    expect(alice.mls.ledgerIDs()).toEqual([entryID])

    expect(asksOnTheWire(hub, recoverySecret)).toEqual([])
    expect(hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))).toHaveLength(1)

    expect(leakedBody(hub, token)).toBe(false)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('a late joiner walks the commit that added it — a frame it can never open — and calls none of it malformed', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x22)

    const daveRole = 'signed-token: dave is a member'
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 0,
      entries: [daveRole],
    })
    const laterEntry = 'signed-token: dave is an admin'
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      entries: [laterEntry],
    })

    const dave = makeMLSPeer({
      hub,
      localDID: 'dave',
      recoverySecret,
      options: { epoch: 1, bodies: [daveRole] },
    })
    await flush()

    expect(dave.mls.seen()).toBe(1)
    expect(dave.mls.commits()).toBe(1)
    expect(dave.mls.epoch()).toBe(2)
    expect(dave.mls.ledgerIDs()).toEqual([memoryEntryID(laterEntry)])

    expect(asksOnTheWire(hub, recoverySecret)).toEqual([])

    await dave.peer.dispose()
  })

  test('a commit whose bodies are not in its frame is dropped, and never retried', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x23)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { recovery: { timeoutMs: 50 } },
    })
    await flush()

    const orphan = memoryEntryID('a body nobody delivered')
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      commit: encodeMemoryCommit({ epoch: 1, committerDID: 'alice', entryIDs: [orphan] }),
    })
    await flush(80)

    expect(bob.mls.seen()).toBe(1)
    expect(bob.mls.commits()).toBe(0)
    expect(bob.mls.epoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush(80)
    expect(bob.mls.commits()).toBe(1)
    expect(bob.mls.epoch()).toBe(2)

    await bob.peer.dispose()
  })

  test('the hub is handed a frame it cannot read, and a peer is handed one it can', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x24)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await flush()

    const token = 'signed-token: a body'
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) })
    await flush()

    const published = hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))
    expect(published).toHaveLength(1)
    const [publishedFrame] = published
    if (publishedFrame === undefined) throw new Error('expected a published commit')
    const frame = decodeHandshakeFrame(publishedFrame.payload)
    expect(frame.kind).toBe(HANDSHAKE_KIND.commit)
    expect(leakedBody(hub, token)).toBe(false)
    expect(hub.published.some((m) => m.topicID === rendezvousTopic(recoverySecret))).toBe(false)

    await alice.peer.dispose()
  })

  test('a build() that adopts cannot seal the bodies, and is told so', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x25)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await flush()

    const token = 'signed-token: a body'
    await expect(
      alice.peer.commit({
        build: async () => {
          const commit = alice.mls.buildCommit([token])
          alice.mls.adopt(commit)
          return {
            commit,
            tokens: [],
            bodies: [token],
            kind: 'ledger' as const,
            journal: commit,
            hubWitness: null,
            onDiscarded: () => {},
            onAccepted: async () => {},
          }
        },
      }),
    ).rejects.toThrow(/already advanced past the epoch/)

    await alice.peer.dispose()
  })
})
