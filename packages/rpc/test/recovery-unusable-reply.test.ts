import {
  deriveBoundTopicID,
  deriveChainID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { controlRecoveryClock, FakeHub } from '@kumiai/rpc-testing'
import { toB64 } from '@sozai/codec'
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
import { chainInfo, delegatedPeers } from './fixtures/delegated-recovery.js'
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

test('an outdated first helper with a hub anchor leaves the delegation available for a usable helper', async () => {
  const s = await delegatedPeers({ refusesLowerEpochs: true, epoch: 2 })
  const recoverySecret = new Uint8Array(32).fill(0x93)
  const outdated = createMemoryGroupMLS({
    epoch: 0,
    localDID: 'carol',
    members: ['alice', 'bob', 'carol'],
    recoverySecret,
    hubAnchor: s.hubAnchor,
  })
  const anchor = s.hubAnchor
  if (anchor == null) throw new Error('Missing anchor')
  const topicID = deriveBoundTopicID({
    chainID: deriveChainID(anchor.genesisKey),
    tag: rendezvousTopic(recoverySecret),
  })
  const proof = toB64(
    encodeSignedHubStatement(
      signHubStatement({
        secretKey: deriveRendezvousKeyPair(recoverySecret).secretKey,
        statement: {
          kind: 'rendezvousProof',
          chainID: deriveChainID(anchor.genesisKey),
          audience: s.hub.chain.audience ?? '',
          requesterDID: 'carol',
          issuedAt: Math.floor(Date.now() / 1000),
        },
      }),
    ),
  )
  const seal = s.bob.mls.sealGroupInfo.bind(s.bob.mls)
  vi.spyOn(s.bob.mls, 'sealGroupInfo').mockImplementation(async (request) => {
    const verified = await outdated.verifyRecoveryRequest(request)
    if (verified == null) throw new Error('Missing request')
    await s.hub.publish({
      senderDID: 'carol',
      topicID,
      proof: async () => proof,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryReply,
        payload: encodeRecoveryReply({
          requestID: verified.requestID,
          groupInfo: await outdated.sealGroupInfo(request),
        }),
      }),
    })
    return seal(request)
  })
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: null, adoptedChild: null })),
    ),
  )
  s.publications.push('001')
  s.verdicts.push('confirmed')
  const apply = vi.spyOn(s.alice.mls, 'applyRecovery')
  expect(await s.alice.peer.recover()).toHaveProperty('advanced', true)
  expect(s.requests).toHaveLength(2)
  expect(apply).toHaveBeenCalledTimes(3)
  expect(s.published).toHaveLength(1)
  expect(s.alice.mls.epoch()).toBe(3)
  expect(outdated.epoch()).toBe(0)
  expect(s.delegateKeys.every((key) => key.every((byte) => byte === 0))).toBe(true)
})

test('a failed reply publication can be retried for the same request', async () => {
  const s = await fixture(true)
  const publish = s.hub.publish.bind(s.hub)
  let failed = false
  vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    if (
      !failed &&
      params.senderDID === 'carol' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryReply
    ) {
      failed = true
      throw new Error('Reply unavailable')
    }
    return publish(params)
  })
  const seal = vi.spyOn(s.usable?.mls ?? s.outdated.mls, 'sealGroupInfo')
  const requestID = 'retry-publication'
  const request = await s.requester.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID,
    asksEveryone: true,
  })
  const frame = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.recoveryRequest,
    payload: encodeRecoveryRequest({ requestID, request }),
  })
  for (let index = 0; index < 3; index++) {
    await s.hub.publish({
      senderDID: 'bob',
      topicID: rendezvousTopic(s.recoverySecret),
      payload: frame,
    })
    await vi.advanceTimersByTimeAsync(20)
  }
  expect(failed).toBe(true)
  expect(seal).toHaveBeenCalledTimes(2)
  expect(
    s.hub.published.filter(
      (message) =>
        message.senderDID === 'carol' &&
        decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryReply,
    ),
  ).toHaveLength(1)
})

test.each([false, true])(
  'a confirmation opened after the deadline keeps its request key and recover result: anchored %s',
  async (anchored) => {
    const s = await delegatedPeers({
      anchored,
      withChain: anchored,
      recovery: { timeoutMs: 1000, deadlineMs: 120_000 },
    })
    if (anchored) {
      s.lookups.push(({ nodes }) =>
        chainInfo(
          (nodes ?? []).map((nodeID) => ({
            nodeID,
            state: 'live',
            head: null,
            adoptedChild: null,
          })),
        ),
      )
      s.publications.push('001')
    }
    s.verdicts.push('confirmed')
    const gate = Promise.withResolvers<void>()
    const open = s.alice.mls.openRecoveryVerdict.bind(s.alice.mls)
    const opening = vi
      .spyOn(s.alice.mls, 'openRecoveryVerdict')
      .mockImplementation(async (params) => {
        await gate.promise
        return open(params)
      })
    const create = vi.spyOn(s.alice.mls, 'createRecoveryRequest')
    const result = vi.fn()
    const attempt = s.alice.peer.recover()
    void attempt.then(result, () => {})
    await vi.advanceTimersByTimeAsync(120_500)
    expect(opening).toHaveBeenCalled()
    expect(result).not.toHaveBeenCalled()
    gate.resolve()
    await vi.advanceTimersByTimeAsync(1100)
    expect(await attempt).toMatchObject({ advanced: true })
    expect(create).toHaveBeenCalledWith(
      expect.objectContaining({ purpose: 'rejoin', deadlineMs: 121_000 }),
    )
    expect(s.alice.mls.epoch()).toBe(2)
    expect(s.requests).toHaveLength(1)
    expect(s.alice.recoveryJournal.record()).toBeNull()
    const commits = s.hub.published.filter(
      (message) =>
        message.senderDID === 'alice' &&
        decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.commit,
    )
    expect(anchored ? s.published : commits).toHaveLength(1)
  },
)

test('a confirmation after the deadline leaves the remaining extra period for ledger bootstrap', async () => {
  const s = await fixture(true)
  const gate = Promise.withResolvers<'authoritative'>()
  const apply = s.requester.mls.applyRecovery.bind(s.requester.mls)
  let complete = true
  vi.spyOn(s.requester.mls, 'isLedgerComplete').mockImplementation(async () => complete)
  vi.spyOn(s.requester.mls, 'bootstrapLedger').mockImplementation(async () => {
    complete = true
  })
  vi.spyOn(s.requester.mls, 'applyRecovery').mockImplementation(async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    const accept = pending.onAccepted
    return {
      ...pending,
      judgeVerdict: () => gate.promise,
      onAccepted: async () => {
        await accept()
        complete = false
      },
    }
  })
  const seal = s.usable?.mls.sealLedger.bind(s.usable.mls)
  if (s.usable == null || seal == null) throw new Error('No helper')
  vi.spyOn(s.usable.mls, 'sealLedger').mockImplementation(async (request) => {
    await new Promise((resolve) => setTimeout(resolve, 20))
    return seal(request)
  })
  const attempt = s.requester.peer.recover()
  await vi.advanceTimersByTimeAsync(10_050)
  gate.resolve('authoritative')
  await vi.advanceTimersByTimeAsync(40)
  expect(await attempt).toMatchObject({ advanced: true })
  expect(complete).toBe(true)
})

test('an anchored retry before key expiry opens a new confirmation window for the same commit', async () => {
  const s = await delegatedPeers()
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: null, adoptedChild: null })),
    ),
  )
  s.publications.push('001')
  const first = s.alice.peer.recover()
  await vi.advanceTimersByTimeAsync(700)
  expect(await first).toMatchObject({ advanced: false })
  expect(s.alice.recoveryJournal.record()?.abandoned).toBe(false)
  s.verdicts.push('confirmed')
  const retry = s.alice.peer.recover()
  await vi.advanceTimersByTimeAsync(50)
  expect(await retry).toMatchObject({ advanced: true })
  expect(s.requests).toHaveLength(1)
  expect(s.published).toHaveLength(1)
})

test('an early confirmation keeps the original ledger bootstrap deadline', async () => {
  const s = await fixture(true)
  const apply = s.requester.mls.applyRecovery.bind(s.requester.mls)
  let complete = true
  vi.spyOn(s.requester.mls, 'isLedgerComplete').mockImplementation(async () => complete)
  vi.spyOn(s.requester.mls, 'openSealedLedger').mockResolvedValue(null)
  vi.spyOn(s.requester.mls, 'applyRecovery').mockImplementation(async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    const accept = pending.onAccepted
    return {
      ...pending,
      onAccepted: async () => {
        await accept()
        complete = false
      },
    }
  })
  const result = vi.fn()
  const attempt = s.requester.peer.recover()
  void attempt.then(result, () => {})
  await vi.advanceTimersByTimeAsync(10_000)
  expect(result).toHaveBeenCalledWith(expect.objectContaining({ advanced: false }))
  expect(await attempt).toMatchObject({ advanced: false })
  expect(complete).toBe(false)
})

test.each(
  [false, true].flatMap((anchored) =>
    (['silent', 'hanging', 'failed abandonment', 'slow'] as const).map((mode) => ({
      anchored,
      mode,
    })),
  ),
)('automatic retries retain one commit: $mode, anchored $anchored', async ({ anchored, mode }) => {
  const s = await delegatedPeers({ anchored, withChain: anchored })
  if (anchored) {
    for (let index = 0; index < 20; index++) {
      s.lookups.push(({ nodes }) =>
        chainInfo(
          (nodes ?? []).map((nodeID) => ({
            nodeID,
            state: 'live',
            head: null,
            adoptedChild: null,
          })),
        ),
      )
      s.publications.push(String(index + 1).padStart(3, '0'))
    }
  }
  const gate = Promise.withResolvers<'authoritative'>()
  const apply = s.alice.mls.applyRecovery.bind(s.alice.mls)
  const discarded = vi.fn()
  vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    const discard = pending.onDiscarded
    pending.onDiscarded = () => {
      discarded()
      discard()
    }
    pending.judgeVerdict = () => gate.promise
    return pending
  })
  const abandon = vi.spyOn(s.alice.recoveryJournal, 'markAbandoned')
  if (mode === 'failed abandonment')
    abandon.mockRejectedValueOnce(new Error('Abandonment unavailable'))
  const publish = vi.mocked(s.hub.publish).getMockImplementation()
  if (publish == null) throw new Error('Missing publication fixture')
  let confirmations = 0
  vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    const kind = decodeHandshakeFrame(params.payload).kind
    const result = await publish(params)
    if (kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
      confirmations++
      const reply = s.hub.published.find(
        (message) => decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
      )
      if (reply != null) await publish(reply)
    }
    return result
  })
  if (mode !== 'silent') s.verdicts.push('confirmed')
  const first = s.alice.peer.recover()
  void first.catch(() => {})
  await vi.advanceTimersByTimeAsync(800)
  expect(await first).toHaveProperty('advanced', false)
  if (mode === 'slow') gate.resolve('authoritative')
  await vi.advanceTimersByTimeAsync(60_000)
  expect(confirmations).toBeGreaterThan(mode === 'slow' ? 1 : 10)
  const commits = s.hub.published.filter(
    (message) =>
      message.senderDID === 'alice' &&
      decodeHandshakeFrame(message.payload).kind === HANDSHAKE_KIND.commit,
  )
  expect(anchored ? s.published : commits).toHaveLength(1)
  expect(abandon).not.toHaveBeenCalled()
  if (mode !== 'slow') expect(discarded).not.toHaveBeenCalled()
  expect(s.alice.mls.epoch()).toBe(mode === 'slow' ? 2 : 1)
  expect(await first).toHaveProperty('advanced', false)
  await s.alice.peer.dispose()
})

test('anchored confirmation gets a full window after slow publication', async () => {
  const s = await delegatedPeers()
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: null, adoptedChild: null })),
    ),
  )
  s.publications.push('001')
  s.verdicts.push('confirmed')
  s.beforePublish(() => vi.setSystemTime(Date.now() + 700))
  const open = s.alice.mls.openRecoveryVerdict.bind(s.alice.mls)
  vi.spyOn(s.alice.mls, 'openRecoveryVerdict').mockImplementation(async (params) => {
    await new Promise((resolve) => setTimeout(resolve, 500))
    return open(params)
  })
  const attempt = s.alice.peer.recover()
  await vi.advanceTimersByTimeAsync(1000)
  expect(await attempt).toHaveProperty('advanced', true)
  expect(s.requests).toHaveLength(1)
  expect(s.published).toHaveLength(1)
})

test.each([false, true])(
  'asksEveryone survives a reply arriving during the freshness check: trusted %s',
  async (trusted) => {
    const s = await fixture(true)
    await s.outdated.peer.dispose()
    const helper = s.usable
    if (helper == null) throw new Error('Missing helper')
    const requestID = 'answer-during-check'
    const request = await s.requester.mls.createRecoveryRequest({
      purpose: 'rejoin',
      requestID,
      asksEveryone: true,
    })
    const answer = async () => {
      await s.hub.publish({
        senderDID: 'alice',
        topicID: rendezvousTopic(s.recoverySecret),
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.recoveryReply,
          payload: encodeRecoveryReply({ requestID, groupInfo: new Uint8Array([0]) }),
        }),
      })
    }
    const checked = vi.fn()
    if (trusted) {
      vi.spyOn(helper.mls, 'trustedResponders').mockResolvedValue(['alice', 'bob', 'carol'])
      const complete = helper.mls.isLedgerComplete.bind(helper.mls)
      vi.spyOn(helper.mls, 'isLedgerComplete').mockImplementationOnce(async () => {
        checked()
        await answer()
        return complete()
      })
    } else {
      vi.spyOn(helper.mls, 'trustedResponders').mockImplementation(async () => {
        checked()
        await answer()
        return null
      })
    }
    await s.hub.publish({
      senderDID: 'bob',
      topicID: rendezvousTopic(s.recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryRequest,
        payload: encodeRecoveryRequest({ requestID, request }),
      }),
    })
    await vi.advanceTimersByTimeAsync(50)
    expect(checked).toHaveBeenCalled()
    expect(
      s.hub.published.filter((message) => {
        const frame = decodeHandshakeFrame(message.payload)
        return (
          message.senderDID === 'carol' &&
          frame.kind === HANDSHAKE_KIND.recoveryReply &&
          decodeRecoveryReply(frame.payload)?.requestID === requestID
        )
      }),
    ).toHaveLength(1)
  },
)
