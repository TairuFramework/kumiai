import { setImmediate } from 'node:timers/promises'
import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import {
  decodeRecoveryConfirmRequest,
  decodeRecoveryVerdict,
  encodeRecoveryConfirmRequest,
} from '../src/recovery.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit, publishedCommitDigest } from './fixtures/commits.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))

function recoveryReplyCount(hub: FakeHub, recoverySecret: Uint8Array): number {
  const topic = rendezvousTopic(recoverySecret)
  return hub.published.filter(
    (m) =>
      m.topicID === topic && decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryReply,
  ).length
}

describe('recovery rendezvous', { concurrent: false }, () => {
  test('a losing fork followed by an applicable external commit produces no confirmation', async () => {
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x45)
    const winning = await publishCommit({
      hub,
      senderDID: 'carol',
      recoverySecret: secret,
      epoch: 1,
    })
    hub.hideFrom('alice', winning.sequenceID)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: secret,
      options: {
        members: ['alice', 'bob', 'carol'],
        recovery: { timeoutMs: 60, deadlineMs: 1000, getDelayMs: () => 0 },
      },
    })
    const bob = createMemoryGroupMLS({
      localDID: 'bob',
      members: ['alice', 'bob', 'carol'],
      recoverySecret: secret,
    })
    try {
      await alice.peer.resync()
      await publishCommit({ hub, senderDID: 'bob', recoverySecret: secret, epoch: 1 })
      await vi.waitFor(() => expect(alice.mls.epoch()).toBe(2))
      const key = vi.spyOn(alice.mls, 'confirmationKey')
      const seal = vi.spyOn(alice.mls, 'sealRecoveryVerdict')
      hub.revealTo('alice', winning.sequenceID)
      const external = await publishCommit({
        hub,
        senderDID: 'bob',
        recoverySecret: secret,
        epoch: 2,
        external: true,
      })
      await vi.waitFor(() => expect(alice.mls.epoch()).toBe(3))
      const requestID = 'stranded-confirm'
      const request = await bob.createRecoveryRequest({ purpose: 'rejoin', requestID })
      await hub.publish({
        senderDID: 'bob',
        topicID: rendezvousTopic(secret),
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryConfirmRequest,
          payload: encodeRecoveryConfirmRequest({
            requestID,
            request,
            position: external.sequenceID,
            commitDigest: publishedCommitDigest(hub, external.sequenceID),
          }),
        }),
      })
      await flush(100)
      expect(key).not.toHaveBeenCalled()
      expect(seal).not.toHaveBeenCalled()
      expect(
        hub.published.filter(
          (message) =>
            decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
        ),
      ).toHaveLength(0)
    } finally {
      await alice.peer.dispose()
    }
  })
  test('a failed verdict seal is retried and a successful seal is cached', async () => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x46)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 500, getDelayMs: () => 0 },
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    const seal = vi
      .spyOn(alice.mls, 'sealRecoveryVerdict')
      .mockRejectedValueOnce(new Error('transient seal failure'))
    const publish = hub.publish.bind(hub)
    let dropped = false
    vi.spyOn(hub, 'publish').mockImplementation(async (value) => {
      if (!dropped && decodeHandshakeFrame(value.payload).kind === HANDSHAKE_KIND.recoveryVerdict) {
        dropped = true
        return publish({ ...value, payload: new Uint8Array([0]) })
      }
      return publish(value)
    })
    try {
      const recovery = bob.peer.recover()
      await drainUntil({
        done: () => seal.mock.calls.length === 1,
        description: 'first recovery seal',
      })
      await vi.advanceTimersByTimeAsync(60)
      await drainUntil({ done: () => dropped, description: 'recovery request drop' })
      await vi.advanceTimersByTimeAsync(60)
      expect((await recovery).advanced).toBe(true)
      expect(dropped).toBe(true)
      expect(seal).toHaveBeenCalledTimes(2)
    } finally {
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })
  test('a later historical reread preserves the originally applied confirmation outcome', async () => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x43)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 1000, getDelayMs: () => 0 },
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    try {
      expect((await bob.peer.recover()).advanced).toBe(true)
      const publication = hub.published.find(
        (message) =>
          decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest,
      )
      if (publication == null) throw new Error('No confirmation request')
      const original = decodeRecoveryConfirmRequest(
        decodeHandshakeFrame(publication.payload).payload,
      )
      expect((await bob.peer.recover()).advanced).toBe(true)
      hub.revealTo('alice', original.position)
      await hub.publish({
        senderDID: 'observer',
        topicID: commitTopic(secret),
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryRequest,
          payload: new Uint8Array([0]),
        }),
      })
      await alice.peer.resync()
      const requestID = 'historical-retransmit'
      const request = await bob.mls.createRecoveryRequest({ purpose: 'rejoin', requestID })
      await hub.publish({
        senderDID: 'bob',
        topicID: rendezvousTopic(secret),
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryConfirmRequest,
          payload: encodeRecoveryConfirmRequest({ ...original, requestID, request }),
        }),
      })
      await drainUntil({
        done: () =>
          hub.published.some((message) => {
            const frame = decodeHandshakeFrame(message.payload)
            return (
              frame.kind === HANDSHAKE_KIND.recoveryVerdict &&
              decodeRecoveryVerdict(frame.payload).requestID === requestID
            )
          }),
        description: 'confirmation verdict publication',
      })
      const response = hub.published.find((message) => {
        const frame = decodeHandshakeFrame(message.payload)
        return (
          frame.kind === HANDSHAKE_KIND.recoveryVerdict &&
          decodeRecoveryVerdict(frame.payload).requestID === requestID
        )
      })
      if (response == null) throw new Error('No historical verdict')
      const { sealed } = decodeRecoveryVerdict(decodeHandshakeFrame(response.payload).payload)
      expect(await bob.mls.openRecoveryVerdict({ sealed, requestID })).toMatchObject({
        verdict: { verdict: 'confirmed' },
      })
    } finally {
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })
  test('a confirmed rejoin captures its anchor once', async () => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x42)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 500, getDelayMs: () => 0 },
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    try {
      await bob.peer.resync()
      const before = bob.anchorStore.captures()
      expect((await bob.peer.recover()).advanced).toBe(true)
      expect(bob.anchorStore.captures() - before).toBe(1)
    } finally {
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })
  test('an ambiguous confirmed adoption is retried before the next lane operation without another rejoin', async () => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x39)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 500, getDelayMs: () => 0 },
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    bob.mls.failNextRecoveryAdopt()
    try {
      const before = bob.mls.epoch()
      await expect(bob.peer.recover()).rejects.toThrow('the process died in the acceptance window')
      expect(bob.mls.epoch()).toBe(before)
      await bob.peer.replay()
      expect(bob.mls.epoch()).toBe(alice.mls.epoch())
      expect(
        hub.published.filter((message) => message.topicID === commitTopic(secret)),
      ).toHaveLength(1)
    } finally {
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })

  test('a commit waits for the entire active recovery before building', async () => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(0x40)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 500, getDelayMs: () => 0 },
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    let release = () => {}
    const pause = new Promise<void>((resolve) => {
      release = resolve
    })
    const seal = alice.mls.sealRecoveryVerdict.bind(alice.mls)
    const sealing = vi
      .spyOn(alice.mls, 'sealRecoveryVerdict')
      .mockImplementation(async (...args) => {
        await pause
        return seal(...args)
      })
    const build = vi.fn(async () => {
      throw new Error('build reached')
    })
    const recovery = bob.peer.recover()
    void recovery.catch(() => {})
    try {
      await drainUntil({
        done: () => sealing.mock.calls.length > 0,
        description: 'recovery seal call',
      })
      const committing = bob.peer.commit({ build })
      void committing.catch(() => {})
      await setImmediate()
      expect(build).not.toHaveBeenCalled()
      release()
      expect((await recovery).advanced).toBe(true)
      await expect(committing).rejects.toThrow('build reached')
      expect(build).toHaveBeenCalledTimes(1)
    } finally {
      release()
      await Promise.all([alice.peer.dispose(), bob.peer.dispose()])
    }
  })
  test('a stranded peer rejoins by external commit, and one responder wins', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x77)
    const members = ['carol', 'dave', 'eve']
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret: rs,
      options: {
        epoch: 3,
        members,
        recovery: { getDelayMs: () => 5 },
      },
    })
    const dave = makeMLSPeer({
      hub,
      localDID: 'dave',
      recoverySecret: rs,
      options: {
        epoch: 3,
        members,
        recovery: { getDelayMs: () => 60 },
      },
    })
    const eve = makeMLSPeer({
      hub,
      localDID: 'eve',
      recoverySecret: rs,
      options: { epoch: 1, members },
    })
    await flush()

    const result = await eve.peer.recover()
    await flush(120)

    expect(result).toEqual({ advanced: true, reenact: [] })
    expect(eve.mls.epoch()).toBe(4)
    expect(carol.mls.epoch()).toBe(4)
    expect(hub.published.filter((m) => m.topicID === commitTopic(rs))).toHaveLength(1)
    const { secret } = await eve.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    expect(eve.peer.anchorEpoch()).toBe(4)
    expect(carol.peer.anchorEpoch()).toBe(4)
    expect(dave.peer.anchorEpoch()).toBe(4)
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 4, protocol: 'chat' }))).toBe(3)
    expect(recoveryReplyCount(hub, rs)).toBe(1)
    expect(carol.mls.leaves().filter((did) => did === 'eve')).toHaveLength(1)

    await carol.peer.dispose()
    await dave.peer.dispose()
    await eve.peer.dispose()
  })

  test('no responder: the deadline burns and the peer stays degraded, and does not throw', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x88)
    const eve = makeMLSPeer({
      hub,
      localDID: 'eve',
      recoverySecret: rs,
      options: {
        epoch: 1,
        recovery: { timeoutMs: 40, deadlineMs: 80 },
      },
    })
    await flush()

    const result = await eve.peer.recover()
    expect(result).toEqual({ advanced: false, reenact: [] })
    expect(eve.mls.epoch()).toBe(1)
    expect(hub.published.filter((m) => m.topicID === commitTopic(rs))).toHaveLength(0)

    await eve.peer.dispose()
  })
})
