import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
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

describe('an external commit cannot name its reader as its author unless it authenticates', () => {
  test('a forged rejoin claiming the reader heals it at most once, and the cursor moves past it', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x71)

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
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    await publishCommit({
      hub,
      senderDID: 'mallory',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'alice',
      signerDID: 'mallory',
      external: true,
    })
    await flush(200)

    const afterFirst = recoveryRequests(hub, rs).length
    expect(afterFirst).toBe(0)

    await wakeLane(hub, rs)
    await wakeLane(hub, rs)
    await wakeLane(hub, rs)
    expect(recoveryRequests(hub, rs)).toHaveLength(afterFirst)

    expect(alice.mls.epoch()).toBe(1)

    await publishCommit({ hub, senderDID: 'bob', recoverySecret: rs, epoch: 1 })
    await flush(200)
    expect(alice.mls.epoch()).toBe(2)
    expect(recoveryRequests(hub, rs)).toHaveLength(afterFirst)

    await alice.peer.dispose()
  })

  test('a forged rejoin claiming a THIRD party is not applied either', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x72)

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

    await publishCommit({
      hub,
      senderDID: 'mallory',
      recoverySecret: rs,
      epoch: 1,
      committerDID: 'bob',
      signerDID: 'mallory',
      external: true,
    })
    await flush(200)

    expect(alice.mls.epoch()).toBe(1)
    expect(alice.mls.commits()).toBe(0)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    await alice.peer.dispose()
  })

  test('a GENUINE rejoin at the reader epoch still applies and still rotates the anchor', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x73)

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
    const anchorBefore = alice.peer.anchorEpoch()

    await publishCommit({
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
    expect(alice.peer.anchorEpoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).not.toBe(anchorBefore)
    expect(recoveryRequests(hub, rs)).toHaveLength(0)

    await alice.peer.dispose()
  })

  test('a genuine rejoin framed AHEAD still heals the peer it left behind', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x74)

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

    await publishCommit({
      hub,
      senderDID: 'bob',
      recoverySecret: rs,
      epoch: 4,
      committerDID: 'bob',
      external: true,
    })
    await flush(300)

    expect(recoveryRequests(hub, rs).length).toBeGreaterThanOrEqual(1)

    await alice.peer.dispose()
  })
})
