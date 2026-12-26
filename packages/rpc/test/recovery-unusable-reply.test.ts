import { controlRecoveryClock, FakeHub } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, test, vi } from 'vitest'

import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import {
  decodeRecoveryReply,
  decodeRecoveryRequest,
  encodeRecoveryReply,
  encodeRecoveryRequest,
} from '../src/recovery.js'
import { rendezvousTopic } from '../src/topic.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

async function fixture(current: boolean) {
  controlRecoveryClock(-1)
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x74)
  const peers: Array<TestPeer> = []
  onTestFinished(async () => {
    for (const { peer } of peers) await peer.dispose()
  })
  const make = async (localDID: string, epoch: number, delay: number) => {
    const crypto = createFakeCrypto({ epoch, localDID })
    const mls = createMemoryGroupMLS({
      epoch,
      localDID,
      recoverySecret,
      members: ['alice', 'bob', 'carol'],
      refusesLowerEpochs: true,
      onAdvance: (at) => crypto.setEpoch(at),
    })
    const peer = makeMLSPeer({
      hub,
      localDID,
      recoverySecret,
      options: {
        mls,
        crypto,
        runtime: createRuntime({ monotonicNow: () => Date.now(), now: () => Date.now() }),
        epoch,
        recovery: { timeoutMs: 100, deadlineMs: 10_000, getDelayMs: () => delay },
      },
    })
    peers.push(peer)
    await peer.peer.resync()
    return peer
  }
  const outdated = await make('alice', 1, 0)
  const usable = current ? await make('carol', 3, 10) : undefined
  const requester = await make('bob', 3, 0)
  return { hub, recoverySecret, outdated, usable, requester }
}

test('an outdated helper that is always first does not block a usable one', async () => {
  const s = await fixture(true)
  const applied = vi.spyOn(s.requester.mls, 'applyRecovery')
  const recovering = s.requester.peer.recover()
  await vi.advanceTimersByTimeAsync(11_000)
  const result = await recovering
  expect(result).toHaveProperty('advanced', true)
  const requests = s.hub.published.filter(
    (message) =>
      message.senderDID === 'bob' &&
      decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryRequest,
  )
  expect(requests).toHaveLength(2)
  const verified = await Promise.all(
    requests.map((message) => {
      const frame = decodeHandshakeFrame(message.payload)
      const request = decodeRecoveryRequest(frame.payload)
      if (request == null) throw new Error('Missing request')
      return s.outdated.mls.verifyRecoveryRequest(request.request)
    }),
  )
  expect(verified[0]?.asksEveryone).toBeUndefined()
  expect(verified[1]?.asksEveryone).toBe(true)
  expect(applied).toHaveBeenCalledTimes(3)
  expect(
    s.hub.published.filter(
      (message) =>
        message.senderDID === 'bob' &&
        decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.commit,
    ),
  ).toHaveLength(1)
})

test('an outdated helper alone publishes nothing', async () => {
  const s = await fixture(false)
  const put = vi.spyOn(s.requester.recoveryJournal, 'put')
  const epoch = s.outdated.mls.epoch()
  const recovering = s.requester.peer.recover()
  await vi.advanceTimersByTimeAsync(11_000)
  expect(await recovering).toHaveProperty('advanced', false)
  expect(put).not.toHaveBeenCalled()
  expect(await s.requester.recoveryJournal.abandoned()).toEqual([])
  expect(s.outdated.mls.epoch()).toBe(epoch)
  expect(
    s.hub.published.some(
      (message) => decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.commit,
    ),
  ).toBe(false)
})

test('a helper that catches up ends the wait', async () => {
  const s = await fixture(false)
  const recovering = s.requester.peer.recover()
  await vi.advanceTimersByTimeAsync(500)
  for (let index = 0; index < 2; index++) s.outdated.mls.adopt(s.outdated.mls.buildCommit([]))
  await vi.advanceTimersByTimeAsync(500)
  expect(await recovering).toHaveProperty('advanced', true)
})

test('a request delivered three times gets one reply from each helper', async () => {
  const s = await fixture(true)
  const requestID = 'repeat-everyone'
  const request = await s.requester.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID,
    asksEveryone: true,
  })
  const topicID = rendezvousTopic(s.recoverySecret)
  const frame = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.recoveryRequest,
    payload: encodeRecoveryRequest({ requestID, request }),
  })
  for (let index = 0; index < 3; index++) {
    await s.hub.publish({ senderDID: 'bob', topicID, payload: frame })
    await vi.advanceTimersByTimeAsync(20)
  }
  const replies = s.hub.published.filter((message) => {
    const decoded = decodeHandshakeFrame(message.payload)
    return (
      decoded.kind === HANDSHAKE_KIND.recoveryReply &&
      decodeRecoveryReply(decoded.payload)?.requestID === requestID
    )
  })
  expect(replies.map((reply) => reply.senderDID).sort()).toEqual(['alice', 'carol'])
  await s.hub.publish({
    senderDID: 'alice',
    topicID,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryReply,
      payload: encodeRecoveryReply({ requestID: 'wrong', groupInfo: new Uint8Array([0]) }),
    }),
  })
  await s.hub.publish({
    senderDID: 'bob',
    topicID,
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryRequest,
      payload: encodeRecoveryRequest({ requestID: 'wrong', request }),
    }),
  })
  await vi.advanceTimersByTimeAsync(20)
  expect(
    s.hub.published.filter(
      (message) =>
        message.senderDID === 'carol' &&
        decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryReply,
    ),
  ).toHaveLength(1)
})
