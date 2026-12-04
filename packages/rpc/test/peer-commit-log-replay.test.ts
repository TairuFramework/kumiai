import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { classifyCommit } from '../src/classify.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit, publishedCommitDigest } from './fixtures/commits.js'
import { encodeMemoryCommit } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 60) => new Promise((r) => setTimeout(r, ms))

const recovery = { timeoutMs: 120, getDelayMs: () => 5, deadlineMs: 600 }

function recoveryRequests(hub: FakeHub, rs: Uint8Array): Array<unknown> {
  const topic = rendezvousTopic(rs)
  return hub.published.filter((m) => {
    if (m.topicID !== topic) return false
    try {
      return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
    } catch {
      return false
    }
  })
}

async function wakeLane(hub: FakeHub, rs: Uint8Array): Promise<void> {
  await hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload: new Uint8Array([0]) })
  await flush(80)
}

type ReplayCommitFrameParams = {
  hub: FakeHub
  rs: Uint8Array
  sequenceID: string
}

async function replayCommitFrame({
  hub,
  rs,
  sequenceID,
}: ReplayCommitFrameParams): Promise<string> {
  const original = hub.published.find((m) => m.sequenceID === sequenceID)
  if (original == null) throw new Error(`no published frame at ${sequenceID}`)
  const result = await hub.publish({
    senderDID: 'mallory',
    topicID: commitTopic(rs),
    payload: original.payload,
    retain: 'log',
  })
  return result.sequenceID
}

describe('a genuine external commit re-published by the hub steers nothing', () => {
  test('a replay after the group moved on is stepped over, and the anchor does not follow it', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x81)

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        recovery,
      },
    })
    await flush()

    const { sequenceID: original } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
    })
    await flush(200)

    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    const anchorAfterRejoin = alice.peer.anchorEpoch()
    const seenAfterRejoin = alice.mls.seen()

    const replayed = await replayCommitFrame({ hub, rs, sequenceID: original })
    expect(replayed > original).toBe(true)
    await flush(200)

    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    expect(alice.mls.seen()).toBe(seenAfterRejoin)
    expect((await alice.mls.rosterEntries()).map((e) => e.did).sort()).toEqual(['alice', 'bob'])
    expect(alice.peer.anchorEpoch()).toBe(anchorAfterRejoin)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)
    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'bob' },
        sequenceID: replayed,
        commitDigest: publishedCommitDigest(hub, replayed),
        state: {
          localDID: 'alice',
          epoch: alice.mls.epoch(),
          appliedByEpoch: new Map([
            [1, { sequenceID: original, digest: publishedCommitDigest(hub, original) }],
          ]),
        },
      }),
    ).toEqual({ row: 'history' })

    await wakeLane(hub, rs)
    await flush(300)
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    expect(alice.mls.seen()).toBe(seenAfterRejoin)
    expect(alice.peer.anchorEpoch()).toBe(anchorAfterRejoin)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    await alice.peer.dispose()
  })

  test('a peer holding no record for that epoch reads both copies as history', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x82)

    const { sequenceID: original } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
    })
    const replayed = await replayCommitFrame({ hub, rs, sequenceID: original })

    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: {
        epoch: 2,
        members: ['alice', 'bob', 'carol'],
        recovery,
      },
    })
    await flush(200)

    expect(carol.mls.epoch()).toBe(2)
    expect(carol.mls.commits()).toBe(0)
    expect(carol.mls.seen()).toBe(0)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)
    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'bob' },
        sequenceID: replayed,
        commitDigest: null,
        state: {
          localDID: 'carol',
          epoch: carol.mls.epoch(),
          appliedByEpoch: new Map(),
        },
      }),
    ).toEqual({ row: 'history' })

    await wakeLane(hub, rs)
    await flush(300)
    expect(carol.mls.epoch()).toBe(2)
    expect(carol.mls.commits()).toBe(0)
    expect(carol.mls.seen()).toBe(0)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    await carol.peer.dispose()
  })

  test('a replay served BEFORE the original is not a fork the original loses', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x83)

    const { sequenceID: original } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
    })
    const replayed = await replayCommitFrame({ hub, rs, sequenceID: original })
    expect(replayed > original).toBe(true)

    hub.hideFrom('alice', original)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        recovery,
      },
    })
    await flush(200)

    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    const anchorAfterApply = alice.peer.anchorEpoch()
    const seenAfterApply = alice.mls.seen()
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    hub.revealTo('alice', original)
    await wakeLane(hub, rs)
    await flush(300)

    expect(recoveryRequests(hub, rs)).toHaveLength(0)
    expect(alice.peer.anchorEpoch()).toBe(anchorAfterApply)
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    expect(alice.mls.seen()).toBe(seenAfterApply)

    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'bob' },
        sequenceID: original,
        commitDigest: publishedCommitDigest(hub, original),
        state: {
          localDID: 'alice',
          epoch: alice.mls.epoch(),
          appliedByEpoch: new Map([
            [1, { sequenceID: replayed, digest: publishedCommitDigest(hub, replayed) }],
          ]),
        },
      }),
    ).toEqual({ row: 'history' })

    await alice.peer.dispose()
  })

  test('two DIFFERENT commits at one epoch still fork, served in the same order', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x84)

    const { sequenceID: loserSeq } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
    })
    const { sequenceID: winnerSeq } = await publishCommit({
      hub,
      senderDID: 'yolanda',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'yolanda',
      external: true,
    })
    expect(winnerSeq > loserSeq).toBe(true)
    expect(publishedCommitDigest(hub, winnerSeq)).not.toBe(publishedCommitDigest(hub, loserSeq))

    hub.hideFrom('alice', loserSeq)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        recovery,
      },
    })
    await flush(200)
    expect(alice.mls.epoch()).toBe(2)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    hub.revealTo('alice', loserSeq)
    await wakeLane(hub, rs)
    for (let i = 0; i < 40 && recoveryRequests(hub, rs).length === 0; i++) await flush(25)
    expect(recoveryRequests(hub, rs).length).toBeGreaterThan(0)

    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'bob' },
        sequenceID: loserSeq,
        commitDigest: publishedCommitDigest(hub, loserSeq),
        state: {
          localDID: 'alice',
          epoch: 2,
          appliedByEpoch: new Map([
            [1, { sequenceID: winnerSeq, digest: publishedCommitDigest(hub, winnerSeq) }],
          ]),
        },
      }),
    ).toEqual({ row: 'fork', appliedSequenceID: winnerSeq, branch: 'losing' })

    await alice.peer.dispose()
  })

  test('a re-sealed copy of an applied commit is history, not a fork', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x85)

    const commit = encodeMemoryCommit({
      epoch: 1,
      committerDID: 'bob',
      entryIDs: [],
      options: { external: true },
    })
    const { sequenceID: original } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
      commit,
      entries: ['e1'],
    })
    const { sequenceID: resealed } = await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      external: true,
      commit,
      entries: ['e2'],
    })
    expect(resealed > original).toBe(true)

    const originalMessage = hub.published.find((m) => m.sequenceID === original)
    const resealedMessage = hub.published.find((m) => m.sequenceID === resealed)
    if (originalMessage == null || resealedMessage == null) {
      throw new Error('published frame missing')
    }
    expect(resealedMessage.payload).not.toEqual(originalMessage.payload)

    expect(publishedCommitDigest(hub, original)).toBe(publishedCommitDigest(hub, resealed))

    hub.hideFrom('alice', original)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        recovery,
      },
    })
    await flush(200)

    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    const anchorAfterApply = alice.peer.anchorEpoch()
    const seenAfterApply = alice.mls.seen()
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    hub.revealTo('alice', original)
    await wakeLane(hub, rs)
    await flush(300)

    expect(recoveryRequests(hub, rs)).toHaveLength(0)
    expect(alice.peer.anchorEpoch()).toBe(anchorAfterApply)
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.commits()).toBe(1)
    expect(alice.mls.seen()).toBe(seenAfterApply)

    expect(
      classifyCommit({
        header: { epoch: 1, committerDID: 'bob' },
        sequenceID: original,
        commitDigest: publishedCommitDigest(hub, original),
        state: {
          localDID: 'alice',
          epoch: alice.mls.epoch(),
          appliedByEpoch: new Map([
            [1, { sequenceID: resealed, digest: publishedCommitDigest(hub, resealed) }],
          ]),
        },
      }),
    ).toEqual({ row: 'history' })

    await alice.peer.dispose()
  })
})
