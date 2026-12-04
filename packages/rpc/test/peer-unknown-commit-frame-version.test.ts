import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { COMMIT_FRAME_VERSION, encodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }

const members = ['alice', 'bob', 'carol']

function futureCommitFrame(): Uint8Array {
  const payload = encodeCommitFrame({
    commit: Uint8Array.from([1, 2, 3]),
    sealedEntries: Uint8Array.from([4, 5]),
  })
  payload[0] = COMMIT_FRAME_VERSION + 1
  return encodeHandshakeFrame({ kind: HANDSHAKE_KIND.commit, payload })
}

function shortCommitFrame(): Uint8Array {
  return encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: Uint8Array.from([COMMIT_FRAME_VERSION, 0]),
  })
}

type PublishParams = {
  hub: FakeHub
  rs: Uint8Array
  payload: Uint8Array
}

function publish({ hub, rs, payload }: PublishParams): Promise<{ sequenceID: string }> {
  return hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload, retain: 'log' })
}

type HealsByParams = {
  hub: FakeHub
  rs: Uint8Array
  did: string
}

function healsBy({ hub, rs, did }: HealsByParams): Array<unknown> {
  const topic = rendezvousTopic(rs)
  return hub.published.filter((m) => {
    if (m.topicID !== topic || m.senderDID !== did) return false
    try {
      return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
    } catch {
      return false
    }
  })
}

const commitFrames = (hub: FakeHub, rs: Uint8Array): number =>
  hub.published.filter((m) => m.topicID === commitTopic(rs)).length

describe('a frame whose commit-frame version this build does not know', {
  concurrent: false,
}, () => {
  test('on the commit topic: the peer heals, and its epoch moves', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x81)

    const { sequenceID } = await publish({ hub, rs, payload: futureCommitFrame() })
    hub.hideFrom('carol', sequenceID)
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await carol.peer.resync()
    expect(carol.mls.epoch()).toBe(1)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await drainUntil({ done: () => bob.mls.epoch() > 1, description: 'Bob epoch advance' })
    await bob.peer.resync()
    await carol.peer.resync()

    expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1)
    expect(bob.mls.epoch()).toBeGreaterThan(1)
    expect(bob.mls.epoch()).toBe(carol.mls.epoch())

    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('the cursor does not step over it as malformed: the peer is stranded, not reconciled', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x82)

    await publish({ hub, rs, payload: futureCommitFrame() })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await flush(220)

    const headBefore = hub.head(commitTopic(rs))
    const framesBefore = commitFrames(hub, rs)

    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }) }),
    ).rejects.toThrow(RecoveryRequiredError)

    expect(commitFrames(hub, rs)).toBe(framesBefore)
    expect(hub.head(commitTopic(rs))).toBe(headBefore)
    expect(bob.mls.epoch()).toBe(1)
    expect(bob.journal.slot()).toBeNull()

    await bob.peer.dispose()
  })

  test('bytes that are not a commit frame at all are still dropped, not healed from', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x83)

    await publish({ hub, rs, payload: shortCommitFrame() })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await flush(220)

    expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(0)
    expect(bob.mls.epoch()).toBe(1)
    await expect(
      bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }) }),
    ).resolves.toBeDefined()

    await bob.peer.dispose()
  })
})
