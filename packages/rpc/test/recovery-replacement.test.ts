import { setTimeout as nativeDelay } from 'node:timers/promises'
import { createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { confirmationTag } from '../src/recovery-confirmation.js'
import { encodeOwedIntent } from '../src/recovery-record.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryGroupMLS, encodeMemoryCommit } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'
import { readRecoveryRecord } from './fixtures/recovery-record.js'
import {
  prepareUnconfirmedRecovery,
  recovery,
  startUnconfirmedRecovery,
  type UnconfirmedRecoveryStart,
} from './fixtures/unconfirmed-recovery.js'

async function start() {
  return startUnconfirmedRecovery({ runtime: createRuntime({ monotonicNow: () => Date.now() }) })
}

type State = UnconfirmedRecoveryStart

function commits(s: State) {
  return s.hub.published.filter((f) => f.topicID === s.topicID && f.senderDID === 'alice')
}

async function finish(attempt: Promise<unknown>) {
  let settled = false
  void attempt
    .finally(() => {
      settled = true
    })
    .catch(() => {})
  await drainUntil({
    done: async () => {
      await nativeDelay(10)
      await vi.advanceTimersByTimeAsync(100)
      return settled
    },
    description: 'recovery settles',
  })
  return attempt
}

async function expire(s: State) {
  vi.setSystemTime(Date.now() + 121_000)
  await finish(s.alice.peer.recover())
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(true)
}

test('before key expiry retries confirm the same publication', async () => {
  const s = await start()
  await finish(s.alice.peer.recover())
  expect(commits(s)).toHaveLength(1)
  expect(new Set(s.asked.map((r) => r.commitDigest)).size).toBe(1)
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(false)
})

test.each([false, true])(
  'expiry replaces an unconfirmed publication after responder advance: %s',
  async (advanced) => {
    const s = await start()
    if (advanced) {
      await publishCommit({
        hub: s.hub,
        senderDID: 'carol',
        recoverySecret: s.recoverySecret,
        epoch: s.bob.mls.epoch(),
      })
      await s.bob.peer.resync()
    }
    await expire(s)
    s.restorePublish()
    expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
    expect(commits(s)).toHaveLength(2)
    expect(s.alice.mls.epoch()).toBe(s.bob.mls.epoch())
  },
)

test('two successive expiries permit a third publication', async () => {
  const s = await start()
  await expire(s)
  await finish(s.alice.peer.recover())
  await s.bob.peer.resync()
  expect(commits(s)).toHaveLength(2)
  await expire(s)
  s.restorePublish()
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
  expect(commits(s)).toHaveLength(3)
})

test('expiry without a surviving responder publishes no replacement', async () => {
  const s = await start()
  await s.bob.peer.dispose()
  await expire(s)
  s.restorePublish()
  for (let round = 0; round < 3; round++) await finish(s.alice.peer.recover())
  expect(commits(s)).toHaveLength(1)
})

test('failed abandonment retains the candidate until the next pass', async () => {
  const s = await start()
  vi.setSystemTime(Date.now() + 121_000)
  const marker = vi
    .spyOn(s.alice.recoveryJournal, 'markAbandoned')
    .mockRejectedValueOnce(new Error('storage unavailable'))
  await finish(s.alice.peer.recover())
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(false)
  expect(commits(s)).toHaveLength(1)
  await finish(s.alice.peer.recover())
  expect(marker).toHaveBeenCalledTimes(2)
  s.restorePublish()
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
  expect(commits(s)).toHaveLength(2)
})

test('restart after expiry abandonment recovers and drains the owed entry once', async () => {
  const owed = 'role:alice=admin'
  const recoveryJournal = createMemoryRecoveryJournal({
    intent: encodeOwedIntent({ owed: [], inFlight: [owed], awaitingBootstrap: null }),
  })
  const s = await startUnconfirmedRecovery({
    recoveryJournal,
    runtime: createRuntime({ monotonicNow: () => Date.now() }),
  })
  await expire(s)
  await s.alice.peer.dispose()
  s.restorePublish()
  const restarted = makeMLSPeer({
    hub: s.hub,
    localDID: 'alice',
    recoverySecret: s.recoverySecret,
    options: { restartOf: s.alice, recovery },
  })
  s.peers.push(restarted)
  expect(await finish(restarted.peer.recover())).toMatchObject({ advanced: true, reenact: [owed] })
  expect((await restarted.peer.replay()).reenact ?? []).toEqual([])
  expect(commits(s)).toHaveLength(2)
})

test.each(['superseded', 'refused'] as const)(
  'a %s verdict after replacement preserves the publication limit',
  async (verdict) => {
    const s = await start()
    await expire(s)
    s.restorePublish()
    const seal = s.bob.mls.sealRecoveryVerdict.bind(s.bob.mls)
    vi.spyOn(s.bob.mls, 'sealRecoveryVerdict').mockImplementation(({ request, verdict: value }) =>
      seal({ request, verdict: { ...value, verdict, reason: 'policy' } }),
    )
    await finish(s.alice.peer.recover())
    expect(commits(s)).toHaveLength(2)
    await finish(s.alice.peer.recover())
    expect(commits(s)).toHaveLength(2)
  },
)

test('a late verdict for an abandoned request cannot confirm its replacement', async () => {
  const s = await start()
  const old = s.asked[0]
  if (old == null) throw new Error('Missing confirmation request')
  const verified = await s.bob.mls.verifyRecoveryRequest(old.request)
  if (verified == null) throw new Error('Invalid request')
  const { key } = await s.bob.mls.confirmationKey({
    position: old.position,
    commitDigest: old.commitDigest,
  })
  const oldVerdict = await s.bob.mls.sealRecoveryVerdict({
    request: old.request,
    verdict: {
      groupID: verified.groupID,
      requestID: old.requestID,
      position: old.position,
      commitDigest: old.commitDigest,
      verdict: 'confirmed',
      epoch: 2,
      tag: confirmationTag(key, old.requestID),
    },
  })
  await expire(s)
  s.restorePublish()
  const seal = vi.spyOn(s.bob.mls, 'sealRecoveryVerdict').mockResolvedValue(oldVerdict)
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: false })
  expect(commits(s)).toHaveLength(2)
  expect(s.alice.mls.epoch()).toBe(1)
  seal.mockRestore()
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
  expect(commits(s)).toHaveLength(2)
})

test('a confirmed candidate awaiting adoption is retained beyond key expiry', async () => {
  const s = await start()
  s.restorePublish()
  const put = s.alice.recoveryJournal.putIntent.bind(s.alice.recoveryJournal)
  vi.spyOn(s.alice.recoveryJournal, 'putIntent').mockRejectedValue(new Error('intent unavailable'))
  await expect(finish(s.alice.peer.recover())).rejects.toThrow('intent unavailable')
  vi.setSystemTime(Date.now() + 121_000)
  await expect(finish(s.alice.peer.recover())).rejects.toThrow('intent unavailable')
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(false)
  expect(commits(s)).toHaveLength(1)
  vi.spyOn(s.alice.recoveryJournal, 'putIntent').mockImplementation(put)
  await s.alice.peer.resync()
  expect(s.alice.mls.epoch()).toBe(2)
  expect(commits(s)).toHaveLength(1)
})

test('a confirmed candidate the current handle can no longer adopt is replaced after expiry', async () => {
  const s = await start()
  s.restorePublish()
  const commit = encodeMemoryCommit({
    epoch: 1,
    committerDID: 'carol',
    entryIDs: [],
    options: {},
  })
  expect(
    await s.alice.mls.processCommit({ commit, context: { senderDID: 'carol' } }),
  ).toMatchObject({ advanced: true })
  const opened = vi.spyOn(s.alice.mls, 'openRecoveryVerdict')
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: false })
  const verdicts = await Promise.all(opened.mock.results.map((result) => result.value))
  expect(verdicts).toContainEqual(
    expect.objectContaining({ verdict: expect.objectContaining({ verdict: 'confirmed' }) }),
  )
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(false)
  expect(commits(s)).toHaveLength(1)
  await expire(s)
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
  expect(commits(s)).toHaveLength(2)
  expect(s.alice.mls.epoch()).toBe(s.bob.mls.epoch())
})

test('the memory port retains a request key for the stated deadline', async () => {
  const s = await start()
  const requester = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
  const responder = createMemoryGroupMLS({ localDID: 'bob', members: ['alice', 'bob'] })
  const requestID = 'long-lived-request'
  const request = await requester.createRecoveryRequest({
    purpose: 'ledger',
    requestID,
    deadlineMs: 180_000,
  })
  const sealed = await responder.sealRecoveryVerdict({
    request,
    verdict: {
      groupID: 'memory-group',
      requestID,
      position: 'position',
      commitDigest: 'digest',
      verdict: 'superseded',
    },
  })
  vi.setSystemTime(Date.now() + 121_000)
  expect(await requester.openRecoveryVerdict({ requestID, sealed })).not.toBeNull()
  vi.setSystemTime(Date.now() + 60_000)
  expect(await requester.openRecoveryVerdict({ requestID, sealed })).toBeNull()
  expect(commits(s)).toHaveLength(1)
})

test.each([600, 180_000])(
  'the peer states the full key lifetime for deadline %s',
  async (deadlineMs) => {
    const s = await prepareUnconfirmedRecovery({
      runtime: createRuntime({ monotonicNow: () => Date.now() }),
      recovery: { ...recovery, deadlineMs },
    })
    const create = vi
      .spyOn(s.alice.mls, 'createRecoveryRequest')
      .mockRejectedValue(new Error('request stopped'))
    await expect(s.alice.peer.recover()).rejects.toThrow('request stopped')
    expect(create).toHaveBeenCalledWith({
      purpose: 'rejoin',
      requestID: expect.any(String),
      deadlineMs: Math.max(120_000, deadlineMs + recovery.timeoutMs),
    })
  },
)

test('key lifetime starts before asynchronous request creation', async () => {
  const s = await prepareUnconfirmedRecovery({
    runtime: createRuntime({ monotonicNow: () => Date.now() }),
  })
  const startedAt = Date.now()
  const create = s.alice.mls.createRecoveryRequest.bind(s.alice.mls)
  vi.spyOn(s.alice.mls, 'createRecoveryRequest').mockImplementation(async (params) => {
    vi.setSystemTime(Date.now() + 300)
    return create(params)
  })
  await finish(s.alice.peer.recover())
  vi.setSystemTime(startedAt + 119_500)
  await finish(s.alice.peer.recover())
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())?.abandoned).toBe(true)
  expect(commits(s)).toHaveLength(1)
})

test('a publication with an unknown position is replayed before any abandonment', async () => {
  const s = await prepareUnconfirmedRecovery({
    runtime: createRuntime({ monotonicNow: () => Date.now() }),
  })
  s.restorePublish()
  const publish = s.hub.publish.bind(s.hub)
  const ids: Array<string | undefined> = []
  vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    if (params.senderDID === 'alice' && params.topicID === s.topicID) {
      ids.push(params.publishID)
      throw new Error('publish unavailable')
    }
    return publish(params)
  })
  const abandon = vi.spyOn(s.alice.recoveryJournal, 'markAbandoned')
  await expect(finish(s.alice.peer.recover())).rejects.toThrow('publish unavailable')
  vi.setSystemTime(Date.now() + 121_000)
  await expect(finish(s.alice.peer.recover())).rejects.toThrow('publish unavailable')
  expect(ids).toHaveLength(2)
  expect(new Set(ids).size).toBe(1)
  expect(abandon).not.toHaveBeenCalled()
  expect(readRecoveryRecord(s.alice.recoveryJournal.record())).toMatchObject({
    position: null,
    abandoned: false,
  })
})

test('lost verdicts without an epoch advance recover through an expiry replacement', async () => {
  const s = await prepareUnconfirmedRecovery({
    runtime: createRuntime({ monotonicNow: () => Date.now() }),
  })
  s.restorePublish()
  const publish = s.hub.publish.bind(s.hub)
  let dropping = true
  let lost = 0
  vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    if (
      dropping &&
      params.senderDID === 'bob' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryVerdict
    ) {
      lost++
      return publish({ ...params, topicID: `undelivered/${params.topicID}` })
    }
    return publish(params)
  })
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: false })
  expect(lost).toBeGreaterThan(0)
  expect(s.bob.mls.epoch()).toBe(2)
  await expire(s)
  dropping = false
  expect(await finish(s.alice.peer.recover())).toMatchObject({ advanced: true })
  expect(commits(s)).toHaveLength(2)
  expect(s.bob.mls.epoch()).toBe(3)
  expect(s.alice.mls.epoch()).toBe(3)
})
