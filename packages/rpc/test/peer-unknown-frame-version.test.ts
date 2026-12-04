import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import {
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_MAGIC,
  HANDSHAKE_VERSION,
} from '../src/handshake.js'
import { decodeRecoveryRequest, encodeRecoveryReply } from '../src/recovery.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const recovery = { timeoutMs: 60, getDelayMs: () => 5, deadlineMs: 250 }

const members = ['alice', 'bob', 'carol']

function futureVersionFrame(): Uint8Array {
  const frame = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: Uint8Array.from([9, 9, 9, 9, 9, 9]),
  })
  frame[HANDSHAKE_MAGIC.length] = HANDSHAKE_VERSION + 1
  return frame
}

function publishFutureFrame(hub: FakeHub, rs: Uint8Array): Promise<{ sequenceID: string }> {
  return hub.publish({
    senderDID: 'zoe',
    topicID: commitTopic(rs),
    payload: futureVersionFrame(),
    retain: 'log',
  })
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

function bobsRecoveryRequest(
  hub: FakeHub,
  rs: Uint8Array,
): { requestID: string; request: Uint8Array } {
  const topic = rendezvousTopic(rs)
  const message = hub.published.find((m) => m.topicID === topic && m.senderDID === 'bob')
  if (message == null) throw new Error('bob never published a recovery request')
  const frame = decodeHandshakeFrame(message.payload)
  if (frame.kind !== HANDSHAKE_KIND.recoveryRequest) {
    throw new Error('bob published something other than a recovery request on the rendezvous')
  }
  return decodeRecoveryRequest(frame.payload)
}

describe('a frame whose handshake version this build does not know', () => {
  test('an unknown future kind on the commit topic requests a heal', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x75)
    const frame = futureVersionFrame()
    frame[HANDSHAKE_MAGIC.length + 1] = 0xee
    await hub.publish({ senderDID: 'zoe', topicID: commitTopic(rs), payload: frame, retain: 'log' })

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await vi.waitFor(() => expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1))
    await bob.peer.dispose()
  })

  test('on the commit topic: the peer heals, and its epoch moves', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x71)

    const { sequenceID } = await publishFutureFrame(hub, rs)
    hub.hideFrom('carol', sequenceID)
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await carol.peer.replay()
    expect(carol.mls.epoch()).toBe(1)

    vi.useFakeTimers()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    try {
      await vi.waitFor(() => {
        expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1)
        expect(bob.mls.epoch()).toBeGreaterThan(1)
        expect(bob.mls.epoch()).toBe(carol.mls.epoch())
      })
    } finally {
      vi.useRealTimers()
    }

    expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1)
    expect(bob.mls.epoch()).toBeGreaterThan(1)
    expect(bob.mls.epoch()).toBe(carol.mls.epoch())

    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('the cursor does not step over it as poison: the peer is stranded, not reconciled', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x72)

    await publishFutureFrame(hub, rs)
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { epoch: 1, members, recovery },
    })
    await vi.waitFor(() => expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1))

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

  test('on the rendezvous topic: a well-formed reply is dropped, not routed to the heal', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x74)

    await publishFutureFrame(hub, rs)
    vi.useFakeTimers()
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 5000, deadlineMs: 10000 },
      },
    })
    try {
      await vi.waitFor(() => expect(healsBy({ hub, rs, did: 'bob' })).toHaveLength(1))

      const { requestID, request } = bobsRecoveryRequest(hub, rs)

      const responder = createMemoryGroupMLS({ recoverySecret: rs, epoch: 1, members })
      const groupInfo = await responder.sealGroupInfo(request)

      const forged = encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryReply,
        payload: encodeRecoveryReply({ requestID, groupInfo }),
      })
      forged[HANDSHAKE_MAGIC.length] = HANDSHAKE_VERSION + 1

      await hub.publish({
        senderDID: 'zoe',
        topicID: rendezvousTopic(rs),
        payload: forged,
      })
      await vi.advanceTimersByTimeAsync(5000)

      expect(bob.mls.epoch()).toBe(1)
      await expect(
        bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['role:zoe=admin'] }) }),
      ).rejects.toThrow(RecoveryRequiredError)
    } finally {
      vi.useRealTimers()
    }

    await bob.peer.dispose()
  })
})
