import { setTimeout as nativeDelay } from 'node:timers/promises'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  deriveRendezvousKeyPair,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { createHubLike } from '@kumiai/hub-client'
import type { HubErrorReason } from '@kumiai/hub-protocol'
import { HubErrors, type HubProtocol, MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { drainUntil } from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, onTestFinished, test, vi } from 'vitest'

import type { AnchorSlot } from '../src/anchor.js'
import { createAnchorSlotQueue } from '../src/anchor-slot.js'
import { finishAnchoredRecovery } from '../src/anchored-recovery.js'
import { decodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { readHubIdentity } from '../src/hub-activation.js'
import { createHubMux } from '../src/hub-mux.js'
import { createHubProofManager } from '../src/hub-proof.js'
import { publishDelegatedAttempt, RecoveryConsistencyError } from '../src/recovery-publication.js'
import {
  decodeOwedIntent,
  encodeRecoveryAttempt,
  type OpenRecoveryRecord,
  openRecoveryRecord,
  type RecoveryAttempt,
  recoveryIdentity,
} from '../src/recovery-record.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { chainInfo, delegatedPeers, scriptedChain } from './fixtures/delegated-recovery.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'

const attempt: RecoveryAttempt = {
  expectedHead: null,
  commit: new Uint8Array([1]),
  epoch: 2,
  requestID: 'request',
  request: new Uint8Array([2]),
  freshIn: null,
  delegated: {
    chainID: 'chain',
    parent: 'parent',
    child: 'child',
    rotation: new Uint8Array([3]),
    delegation: new Uint8Array([4]),
    notAfter: 600,
  },
}
const record: OpenRecoveryRecord = {
  publishID: 'publication',
  identity: recoveryIdentity(attempt.commit),
  content: encodeRecoveryAttempt(attempt),
  position: null,
  fingerprint: null,
  abandoned: false,
  attempt,
}
const error = (reason: HubErrorReason | 'transport failure') =>
  reason === 'transport failure'
    ? new Error(reason)
    : HubErrors.create(reason, { message: 'opaque' })
const info = (state: 'live' | null) =>
  chainInfo([{ nodeID: 'child', state, adoptedChild: null, head: null }])

test('accepts and returns the position', async () => {
  const s = scriptedChain()
  s.publications.push('001')
  expect(await publishDelegatedAttempt({ ...s, record })).toEqual({
    kind: 'accepted',
    position: '001',
  })
})

test.each(['HEAD_MISMATCH', 'SUPERSEDED'] as const)(
  '%s refuses without a lookup',
  async (reason) => {
    const s = scriptedChain()
    s.publications.push(error(reason))
    expect(await publishDelegatedAttempt({ ...s, record })).toEqual({ kind: 'refused' })
    expect(s.calls).toEqual(['publish'])
  },
)

test('an invalid statement with an unknown child refuses', async () => {
  const s = scriptedChain()
  s.publications.push(error('INVALID_STATEMENT'))
  s.lookups.push(info(null))
  expect(await publishDelegatedAttempt({ ...s, record })).toEqual({ kind: 'refused' })
})

test('an invalid statement with a known child replays the same bytes once', async () => {
  const s = scriptedChain()
  s.publications.push(error('INVALID_STATEMENT'), '002')
  s.lookups.push(info('live'))
  expect(await publishDelegatedAttempt({ ...s, record })).toEqual({
    kind: 'accepted',
    position: '002',
  })
  expect(s.calls).toEqual([
    'publish',
    { info: { chainID: 'chain', nodes: ['parent', 'child'] } },
    'publish',
  ])
})

test('a second invalid statement with a known child raises a consistency error', async () => {
  const s = scriptedChain()
  s.publications.push(error('INVALID_STATEMENT'), error('INVALID_STATEMENT'))
  s.lookups.push(info('live'))
  await expect(publishDelegatedAttempt({ ...s, record })).rejects.toMatchObject({
    name: 'RecoveryConsistencyError',
    publishID: 'publication',
    child: 'child',
  })
  expect(s.calls).toHaveLength(3)
  expect(RecoveryConsistencyError).toBeDefined()
})

test('a failed lookup keeps the attempt', async () => {
  const s = scriptedChain()
  const failure = new Error('lookup failed')
  s.publications.push(error('INVALID_STATEMENT'))
  s.lookups.push(failure)
  await expect(publishDelegatedAttempt({ ...s, record })).rejects.toBe(failure)
})

test('a lookup reply without the child keeps the attempt', async () => {
  const s = scriptedChain()
  s.publications.push(error('INVALID_STATEMENT'))
  s.lookups.push(chainInfo([]))
  await expect(publishDelegatedAttempt({ ...s, record })).rejects.toThrow()
})

test.each(['HEAD_MISMATCH', 'SUPERSEDED', 'NODE_UNKNOWN', 'RATE_LIMITED'] as const)(
  '%s on the second replay keeps the attempt',
  async (reason) => {
    const s = scriptedChain()
    const failure = error(reason)
    s.publications.push(error('INVALID_STATEMENT'), failure)
    s.lookups.push(info('live'))
    await expect(publishDelegatedAttempt({ ...s, record })).rejects.toBe(failure)
  },
)

test.each(['NODE_UNKNOWN', 'RATE_LIMITED', 'transport failure'] as const)(
  '%s keeps the attempt',
  async (reason) => {
    const s = scriptedChain()
    const failure = error(reason)
    s.publications.push(failure)
    await expect(publishDelegatedAttempt({ ...s, record })).rejects.toBe(failure)
    expect(s.calls).toEqual(['publish'])
  },
)

test('a hub-anchored group without a chain capability sends no group-info request', async () => {
  const s = await delegatedPeers({ withChain: false })
  await expect(s.finish()).rejects.toThrow('chain capability')
  expect(
    s.hub.published.filter(
      (p) => decodeHandshakeFrame(p.payload).kind === HANDSHAKE_KIND.recoveryRequest,
    ),
  ).toHaveLength(0)
})

test('the record is durable before the publish and holds the published bytes', async () => {
  const s = await delegatedPeers()
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: null, adoptedChild: null })),
    ),
  )
  s.publications.push('001')
  const journal = s.alice.recoveryJournal
  const put = journal.put.bind(journal)
  const held = Promise.withResolvers<void>()
  const entered = Promise.withResolvers<void>()
  vi.spyOn(journal, 'put').mockImplementation(async (record) => {
    entered.resolve()
    await held.promise
    await put(record)
  })
  let settled = false
  const recovering = s.alice.peer.recover().finally(() => {
    settled = true
  })
  void recovering.catch(() => {})
  await drainUntil({
    done: () => vi.mocked(journal.put).mock.calls.length === 1,
    description: 'journal put entered',
  })
  await entered.promise
  await nativeDelay(20)
  expect(s.published).toHaveLength(0)
  held.resolve()
  await drainUntil({
    done: async () => {
      await nativeDelay(10)
      await vi.advanceTimersByTimeAsync(100)
      return s.published.length === 1
    },
    description: 'held publication released',
  })
  await drainUntil({
    done: async () => {
      await nativeDelay(10)
      await vi.advanceTimersByTimeAsync(100)
      return settled
    },
    description: 'durable recovery settles',
  })
  await recovering
  expect(s.published).toHaveLength(1)
  const stored = s.alice.recoveryJournal?.record()
  expect(stored).not.toBeNull()
  if (stored == null) throw new Error('Missing record')
  const saved = openRecoveryRecord(stored)
  expect(saved.attempt.delegated).not.toBeNull()
  expect(saved.attempt.freshIn).toBeNull()
  expect(s.calls).toContain('publish')
  const publication = s.published[0]
  if (publication == null) throw new Error('Missing publication')
  expect(decodeCommitFrame(decodeHandshakeFrame(publication.payload).payload).commit).toEqual(
    saved.attempt.commit,
  )
  expect(publication.transition).toEqual({
    rotation: saved.attempt.delegated?.rotation,
    delegation: saved.attempt.delegated?.delegation,
    handover: null,
  })
})

const liveParent =
  (head: string | null = null) =>
  ({ nodes }: { nodes?: Array<string> }) =>
    chainInfo((nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head, adoptedChild: null })))

test('the rotation names the bound commit topic and the parent head', async () => {
  const s = await delegatedPeers({ distinctChildren: true })
  s.lookups.push(liveParent(), liveParent('001'))
  s.publications.push('001', '002')
  s.verdicts.push('superseded')
  const heads: Array<string | null> = []
  s.beforePublish(() => {
    const stored = s.alice.recoveryJournal?.record()
    if (stored == null) throw new Error('Publication preceded durable record')
    const record = openRecoveryRecord(stored)
    const bytes = record.attempt.delegated?.rotation
    if (bytes == null) throw new Error('Missing rotation')
    const statement = decodeHubStatement(decodeSignedHubStatement(bytes).statement)
    if (statement.kind !== 'rotation') throw new Error('Expected rotation')
    expect(statement).toMatchObject({ commitTopic: s.topic, publishID: record.publishID })
    heads.push(statement.expectedHead)
  })
  await s.finish()
  expect(heads).toEqual([null, '001'])
})

test('queued app reads refused for missing proof do not delay delegated recovery', async () => {
  const s = await delegatedPeers({ queuedApp: true })
  expect(await s.alice.appOutbox.list()).toHaveLength(1)
  s.refuseCommitReads()
  await expect(s.alice.peer.resync()).rejects.toMatchObject({ reason: 'PROOF_REQUIRED' })
  s.lookups.push(liveParent())
  s.publications.push('001')
  s.verdicts.push('confirmed')
  const started = Date.now()
  expect(await s.finish()).toMatchObject({ advanced: true })
  expect(Date.now() - started).toBeLessThan(1000)
  expect(s.published).toHaveLength(1)
  expect(s.refusedReads.length).toBeGreaterThan(0)
  expect(new Set(s.refusedReads)).toEqual(new Set([s.topic]))
  expect(
    s.calls.filter((call) => typeof call === 'object' && call != null && 'refusedRead' in call),
  ).toEqual(s.refusedReads.map((topicID) => ({ refusedRead: topicID })))
  await drainUntil({
    done: async () => {
      await vi.advanceTimersByTimeAsync(1000)
      return (await s.alice.appOutbox.list()).length === 0
    },
    description: 'the queued app entry is delivered after recovery',
    timeoutMs: 5000,
  })
})

test('a queued app entry is delivered after an anchored delegated recovery', async () => {
  const s = await delegatedPeers({ queuedApp: true })
  expect(await s.alice.appOutbox.list()).toHaveLength(1)
  s.lookups.push(liveParent())
  s.publications.push('001')
  s.verdicts.push('confirmed')
  expect(await s.finish()).toMatchObject({ advanced: true })
  expect(s.alice.mls.epoch()).toBe(2)
  await drainUntil({
    done: async () => {
      await vi.advanceTimersByTimeAsync(1000)
      return (await s.alice.appOutbox.list()).length === 0
    },
    description: 'the queued app entry is delivered',
    timeoutMs: 5000,
  })
  const appFrames = vi
    .mocked(s.hub.publish)
    .mock.calls.filter(
      ([params]) =>
        params.senderDID === 'alice' && params.retain === 'log' && params.topicID !== s.topic,
    )
  expect(appFrames.length).toBeGreaterThan(0)
})

test('a queued app entry is delivered after a restart finishes an adopted anchored recovery', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push('001')
  s.verdicts.push('confirmed')
  s.alice.recoveryJournal.crashAt({ method: 'clear', applied: false })
  await expect(s.finish()).rejects.toThrow('crashed')
  expect(s.alice.mls.epoch()).toBe(2)
  await s.alice.peer.dispose()
  await s.alice.appOutbox.put({
    seq: 0,
    protocol: 'chat',
    prc: 'chat/posted',
    data: new Uint8Array([1]),
    lastAttempt: null,
  })
  const alice = await s.restart()
  expect(await alice.appOutbox.list()).toHaveLength(1)
  await alice.peer.replay()
  expect(alice.recoveryJournal.record()).toBeNull()
  await drainUntil({
    done: async () => {
      await vi.advanceTimersByTimeAsync(1000)
      return (await alice.appOutbox.list()).length === 0
    },
    description: 'the queued app entry is delivered after the restart',
    timeoutMs: 5000,
  })
})

test('three refusals end the attempt with backoff', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent(), liveParent(), liveParent())
  s.publications.push(error('HEAD_MISMATCH'), error('SUPERSEDED'), error('HEAD_MISMATCH'))
  await s.alice.peer.recover()
  expect(s.requests).toHaveLength(3)
  expect(s.published).toHaveLength(3)
  expect(s.alice.recoveryJournal.record()).toBeNull()
  s.setReply(false)
  await nativeDelay(20)
  expect(s.requests).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(999)
  expect(s.requests).toHaveLength(3)
  await vi.advanceTimersByTimeAsync(1)
  expect(s.requests).toHaveLength(4)
})

type DelegatedPeers = Awaited<ReturnType<typeof delegatedPeers>>

const startedCount = (s: DelegatedPeers) =>
  s.events.filter((event) => event.phase === 'started').length

const refuseThree = async (s: DelegatedPeers) => {
  s.lookups.push(liveParent(), liveParent(), liveParent())
  s.publications.push(error('HEAD_MISMATCH'), error('SUPERSEDED'), error('HEAD_MISMATCH'))
  await s.alice.peer.recover()
  s.setReply(false)
  expect(s.requests).toHaveLength(3)
}

const catchUp = async (
  s: DelegatedPeers,
  { epoch, expectedHead }: { epoch: number; expectedHead: string | null } = {
    epoch: 1,
    expectedHead: null,
  },
) => {
  const { sequenceID } = await publishCommit({
    hubAnchor: s.hubAnchor,
    hub: s.hub,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch,
    expectedHead,
  })
  await s.alice.peer.resync()
  expect(s.alice.mls.epoch()).toBe(epoch + 1)
  return sequenceID
}

test('a queued fresh request is dropped when ordinary commits catch the peer up', async () => {
  const s = await delegatedPeers()
  await refuseThree(s)
  await catchUp(s)
  expect(s.requests).toHaveLength(3)
  const started = s.events.filter((event) => event.phase === 'started').length
  await vi.advanceTimersByTimeAsync(65_000)
  expect(s.requests).toHaveLength(3)
  expect(s.events.filter((event) => event.phase === 'started')).toHaveLength(started)
})

test('a queued fresh request still runs when the peer has not caught up', async () => {
  const s = await delegatedPeers()
  await refuseThree(s)
  const started = s.events.filter((event) => event.phase === 'started').length
  await vi.advanceTimersByTimeAsync(1000)
  await drainUntil({
    done: () => s.requests.length === 4,
    description: 'the queued fresh request runs',
  })
  expect(s.events.filter((event) => event.phase === 'started')).toHaveLength(started + 1)
})

const waitForFresh = async (s: DelegatedPeers) => {
  s.lookups.push(liveParent())
  s.publications.push(error('RATE_LIMITED'))
  await expect(s.finish()).rejects.toThrow()
  s.setReply(false)
  s.publications.push(error('HEAD_MISMATCH'))
  await vi.advanceTimersByTimeAsync(1000)
  await drainUntil({
    done: () =>
      s.events.some((event) => event.phase === 'failed' && event.reason === 'unconfirmed'),
    description: 'the automatic attempt queues a fresh request',
  })
  expect(s.requests).toHaveLength(1)
}

test('a fresh request queued with its own heal is dropped once the peer catches up', async () => {
  const s = await delegatedPeers()
  await waitForFresh(s)
  const started = startedCount(s)
  const head = await catchUp(s)
  await catchUp(s, { epoch: 2, expectedHead: head })
  await vi.advanceTimersByTimeAsync(65_000)
  expect(s.requests).toHaveLength(1)
  expect(startedCount(s)).toBe(started)
})

test('a fresh request queued with its own heal still runs when the peer has not caught up', async () => {
  const s = await delegatedPeers()
  await waitForFresh(s)
  const started = startedCount(s)
  await s.alice.peer.resync()
  await vi.advanceTimersByTimeAsync(65_000)
  expect(startedCount(s)).toBeGreaterThan(started)
})

test('an explicit recover still runs while a caught-up fresh request is queued', async () => {
  const s = await delegatedPeers()
  await refuseThree(s)
  await catchUp(s)
  const started = startedCount(s)
  await s.finish().catch(() => {})
  expect(startedCount(s)).toBe(started + 1)
})

test('a heal requested by a lifted block still runs after the peer catches up', async () => {
  const s = await delegatedPeers()
  await refuseThree(s)
  const get = vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
    publishID: 'malformed',
    identity: new Uint8Array(32),
    content: new Uint8Array([99]),
    position: null,
    fingerprint: null,
    abandoned: false,
  })
  await s.alice.peer.replay()
  await catchUp(s)
  get.mockResolvedValue(null)
  const started = startedCount(s)
  await s.alice.peer.replay()
  await drainUntil({
    done: () => startedCount(s) > started,
    description: 'the lifted block heal runs',
  })
})

test('an unresolved recovery publication keeps a caught-up fresh request', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push(error('RATE_LIMITED'))
  await expect(s.finish()).rejects.toThrow()
  s.setReply(false)
  await publishCommit({
    hubAnchor: s.hubAnchor,
    hub: s.hub,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 1,
  })
  s.publications.push(error('HEAD_MISMATCH'))
  const requestsPublished = () =>
    vi
      .mocked(s.hub.publish)
      .mock.calls.filter(
        ([params]) =>
          params.senderDID === 'alice' &&
          decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryRequest,
      ).length
  const before = requestsPublished()
  await s.restart()
  await s.alice.peer.replay()
  expect(s.alice.mls.epoch()).toBe(2)
  await drainUntil({
    done: () => requestsPublished() > before,
    description: 'the fresh request runs',
  })
})

test('a parent that is not live starts a fresh request without publishing', async () => {
  const s = await delegatedPeers()
  s.lookups.push(
    ({ nodes }) =>
      chainInfo(
        (nodes ?? []).map((nodeID) => ({
          nodeID,
          state: 'superseded',
          head: null,
          adoptedChild: null,
        })),
      ),
    liveParent(),
  )
  s.publications.push('002')
  await s.finish()
  expect(
    s.calls.filter((call) => typeof call === 'object' && call != null && 'info' in call),
  ).toHaveLength(2)
  expect(s.published).toHaveLength(1)
  expect(s.requestDiscards).toEqual([s.requests[0]])
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
  expect(s.candidateDiscards[1]?.discard).not.toHaveBeenCalled()
})

test('a failing first put publishes nothing and discards the candidate', async () => {
  const s = await delegatedPeers()
  const apply = s.alice.mls.applyRecovery.bind(s.alice.mls)
  const discarded = vi.fn()
  vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async (params) => {
    const pending = await apply(params)
    if (pending != null && !('renewalRequired' in pending)) {
      const discard = pending.onDiscarded
      pending.onDiscarded = () => {
        discarded()
        discard()
      }
    }
    return pending
  })
  s.lookups.push(liveParent())
  s.alice.recoveryJournal?.failNext('put')
  await expect(s.finish()).rejects.toThrow()
  expect(s.published).toHaveLength(0)
  expect(discarded).toHaveBeenCalledOnce()
})

test('an expired anchored candidate uses the current parent head for its replacement', async () => {
  const s = await delegatedPeers({ distinctChildren: true })
  s.lookups.push(liveParent(), liveParent('001'))
  s.publications.push('001', '002')
  await s.finish()
  const record = s.alice.recoveryJournal?.record()
  if (record == null) throw new Error('Missing first record')
  vi.setSystemTime(Date.now() + 121_000)
  await s.finish()
  expect(s.alice.recoveryJournal?.record()?.abandoned).toBe(true)
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
  expect(s.requestDiscards).toEqual([s.requests[0]])
  await s.finish()
  const replacement = s.alice.recoveryJournal?.record()
  if (replacement == null) throw new Error('Missing replacement')
  expect(openRecoveryRecord(replacement).attempt.expectedHead).toBe('001')
  expect(replacement.publishID).not.toBe(record.publishID)
})

test.each(['lookup', 'signing', 'put', 'timeout', 'application'])(
  '%s discards the delegate key',
  async (failure) => {
    const s = await delegatedPeers()
    if (failure === 'lookup') s.lookups.push(new Error('lookup failed'))
    else s.lookups.push(liveParent())
    if (failure === 'timeout') s.setReply(false)
    if (failure === 'put') s.alice.recoveryJournal?.failNext('put')
    if (failure === 'application')
      vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async () => {
        s.setReply(false)
        throw new Error('application failed')
      })
    if (failure === 'signing') {
      const apply = s.alice.mls.applyRecovery.bind(s.alice.mls)
      vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async (params) => {
        const pending = await apply(params)
        if (pending != null && !('renewalRequired' in pending))
          pending.signRotation = async () => {
            throw new Error('signing failed')
          }
        return pending
      })
    }
    await s.finish().catch(() => {})
    expect(s.delegateKeys.length).toBeGreaterThan(0)
    for (const key of s.delegateKeys) expect(key).toEqual(new Uint8Array(32))
    expect(s.requestDiscards).toEqual(s.requests)
    for (const owner of s.candidateDiscards) expect(owner.discard).toHaveBeenCalledOnce()
    expect(s.published).toHaveLength(0)
  },
)

test('a live consistency error blocks recovery and arms no timer', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent(), liveParent())
  s.publications.push(error('INVALID_STATEMENT'), error('INVALID_STATEMENT'))
  await expect(s.finish()).rejects.toBeInstanceOf(RecoveryConsistencyError)
  const stored = s.alice.recoveryJournal?.record()
  expect(stored).not.toBeNull()
  expect(s.delegateKeys.every((key) => key.every((byte) => byte === 0))).toBe(true)
  expect(s.requestDiscards).toEqual(s.requests)
  for (const owner of s.candidateDiscards) expect(owner.discard).toHaveBeenCalledOnce()
  await vi.advanceTimersByTimeAsync(65_000)
  expect(s.published).toHaveLength(2)
  expect(s.alice.recoveryJournal?.record()).toEqual(stored)
  await publishCommit({
    hubAnchor: s.hubAnchor,
    hub: s.hub,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 1,
  })
  await s.alice.peer.resync()
  expect(s.alice.mls.epoch()).toBe(2)
})

test.each(['creation', 'application', 'parent lookup', 'signing'])(
  'disposal during %s discards the delegate key',
  async (stage) => {
    const s = await delegatedPeers()
    s.lookups.push(liveParent())
    if (stage === 'creation') {
      const create = s.alice.mls.createRecoveryRequest.bind(s.alice.mls)
      vi.spyOn(s.alice.mls, 'createRecoveryRequest').mockImplementation(async (params) => {
        void s.alice.peer.dispose()
        return create(params)
      })
    } else if (stage === 'parent lookup') {
      vi.spyOn(s.chain, 'info').mockImplementation(async (params) => {
        void s.alice.peer.dispose()
        return liveParent()(params)
      })
    } else {
      const apply = s.alice.mls.applyRecovery.bind(s.alice.mls)
      vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async (params) => {
        const pending = await apply(params)
        if (stage === 'application') void s.alice.peer.dispose()
        else if (pending != null && !('renewalRequired' in pending)) {
          const sign = pending.signRotation
          pending.signRotation = async (transcript) => {
            void s.alice.peer.dispose()
            return sign(transcript)
          }
        }
        return pending
      })
    }
    await expect(s.finish()).rejects.toThrow()
    expect(s.delegateKeys.length).toBeGreaterThan(0)
    for (const key of s.delegateKeys) expect(key).toEqual(new Uint8Array(32))
    expect(s.requestDiscards).toEqual(s.requests)
    for (const owner of s.candidateDiscards) expect(owner.discard).toHaveBeenCalledOnce()
    expect(s.published).toHaveLength(0)
  },
)

test('superseded confirmations count towards the refusal limit', async () => {
  const s = await delegatedPeers({ distinctChildren: true })
  s.lookups.push(liveParent(), liveParent('001'), liveParent('002'))
  s.publications.push('001', '002', '003')
  s.verdicts.push('superseded', 'superseded', 'superseded')
  expect(await s.finish()).toMatchObject({ advanced: false })
  expect(s.published).toHaveLength(3)
  expect(s.requestDiscards).toEqual(s.requests)
  for (const owner of s.candidateDiscards) expect(owner.discard).toHaveBeenCalledOnce()
})

test('two accepted and abandoned attempts do not stop a third', async () => {
  const s = await delegatedPeers({ distinctChildren: true })
  s.lookups.push(liveParent(), liveParent('001'), liveParent('002'))
  s.publications.push('001', '002', '003')
  s.verdicts.push('superseded', 'superseded')
  await s.finish()
  await s.finish()
  expect(s.published).toHaveLength(3)
  const saved = s.alice.recoveryJournal?.record()
  if (saved == null) throw new Error('Missing third attempt')
  expect(openRecoveryRecord(saved).attempt.freshIn).toBeNull()
})

test('a kept candidate is still confirmed on a later pass', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push('001')
  await s.finish()
  expect(s.requestDiscards).toHaveLength(0)
  expect(s.candidateDiscards[0]?.discard).not.toHaveBeenCalled()
  s.verdicts.push('confirmed')
  expect(await s.finish()).toMatchObject({ advanced: true })
  expect(s.published).toHaveLength(1)
  expect(s.requestDiscards).toEqual(s.requests)
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
})

test.each(['request publish failure', 'waiting for the reply'])(
  '%s discards the delegate key',
  async (stage) => {
    const s = await delegatedPeers()
    s.setReply(false)
    const publish = vi.mocked(s.hub.publish).getMockImplementation()
    if (publish == null) throw new Error('Missing scripted publish')
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryRequest) {
        if (stage === 'request publish failure') throw new Error('request publish failed')
        void s.alice.peer.dispose()
      }
      return publish(params)
    })
    await expect(s.finish()).rejects.toThrow()
    expect(s.delegateKeys.length).toBeGreaterThan(0)
    for (const key of s.delegateKeys) expect(key).toEqual(new Uint8Array(32))
    expect(s.requestDiscards).toEqual(s.requests)
    for (const owner of s.candidateDiscards) expect(owner.discard).toHaveBeenCalledOnce()
    expect(s.published).toHaveLength(0)
  },
)

test('a missing chain capability refuses configuration before ledger gathering', async () => {
  const s = await delegatedPeers({ withChain: false })
  vi.spyOn(s.alice.mls, 'isLedgerComplete').mockResolvedValue(false)
  await expect(s.finish()).rejects.toMatchObject({
    name: 'HubActivationError',
    phase: 'configuration',
  })
  expect(s.hub.published).toEqual([])
  expect(s.calls).toEqual([])
})

test('a group without a hub anchor publishes without a transition', async () => {
  const s = await delegatedPeers(false, false)
  await s.finish()
  const commits = s.hub.published.filter(
    (p) => decodeHandshakeFrame(p.payload).kind === HANDSHAKE_KIND.commit,
  )
  expect(commits).toHaveLength(1)
  expect(commits[0]).not.toHaveProperty('transition')
  expect(s.calls).toHaveLength(0)
})

test('a head mismatch clears the attempt, keeps the intent and uses a fresh delegation', async () => {
  const s = await delegatedPeers({ owed: ['role:carol=admin'] })
  s.lookups.push(liveParent(), liveParent())
  s.publications.push(error('HEAD_MISMATCH'), '002')
  const clear = s.alice.recoveryJournal.clear.bind(s.alice.recoveryJournal)
  const cleared: Array<string> = []
  vi.spyOn(s.alice.recoveryJournal, 'clear').mockImplementation(async (publishID) => {
    await clear(publishID)
    expect(s.alice.recoveryJournal.record()).toBeNull()
    const intent = s.alice.recoveryJournal.intent()
    if (intent == null) throw new Error('Missing retained intent')
    expect(decodeOwedIntent(intent).owed).toContain('role:carol=admin')
    cleared.push(publishID)
  })
  await s.finish()
  expect(cleared).toEqual([s.published[0]?.publishID])
  expect(s.published[1]?.publishID).not.toBe(s.published[0]?.publishID)
  const delegations = s.published.map((p) => {
    if (p.transition?.delegation == null) throw new Error('Missing delegation')
    const statement = decodeHubStatement(
      decodeSignedHubStatement(p.transition.delegation).statement,
    )
    if (statement.kind !== 'delegation') throw new Error('Expected delegation')
    return statement.delegateKey
  })
  expect(delegations[1]).not.toEqual(delegations[0])
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
  expect(s.candidateDiscards[1]?.discard).not.toHaveBeenCalled()
  expect(s.requestDiscards).toEqual([s.requests[0]])
})

test('disposal releases a retained candidate and its request once', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push('001')
  await s.finish()
  expect(s.requestDiscards).toHaveLength(0)
  expect(s.candidateDiscards[0]?.discard).not.toHaveBeenCalled()
  await s.alice.peer.dispose()
  expect(s.requestDiscards).toEqual(s.requests)
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
})

test('a refused confirmation releases the candidate and request once', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push('001')
  s.verdicts.push('refused')
  expect(await s.finish()).toMatchObject({ advanced: false })
  expect(s.alice.recoveryJournal.record()?.abandoned).toBe(true)
  expect(s.requestDiscards).toEqual(s.requests)
  expect(s.candidateDiscards[0]?.discard).toHaveBeenCalledOnce()
})

test('the scripted hub rejects invalid bindings before consuming a valid publication result', async () => {
  const s = await delegatedPeers()
  s.lookups.push(liveParent())
  s.publications.push(error('RATE_LIMITED'))
  await expect(s.finish()).rejects.toThrow()
  const publication = s.published[0]
  if (publication?.transition == null) throw new Error('Missing publication')
  s.publications.push('002')
  await expect(
    s.hub.publish({ ...publication, topicID: commitTopic(new Uint8Array(32).fill(0x93)) }),
  ).rejects.toThrow()
  await expect(s.hub.publish({ ...publication, retain: undefined })).rejects.toThrow()
  const invalid = publication.transition.delegation?.slice()
  if (invalid == null) throw new Error('Missing delegation')
  const corrupted = invalid.map((byte, index) => (index === invalid.length - 1 ? byte ^ 1 : byte))
  await expect(
    s.hub.publish({
      ...publication,
      transition: { ...publication.transition, delegation: corrupted },
    }),
  ).rejects.toThrow()
  await expect(s.hub.publish({ ...publication, expectedHead: 'wrong' })).rejects.toThrow()
  expect(s.publications).toEqual(['002'])
  await expect(s.hub.publish(publication)).resolves.toEqual({ sequenceID: '002' })
})

test.each(['localFactory', 'hub'] as const)(
  'rendezvous-only recovery publishes despite refused commit subscription',
  async (refusal) => {
    const serverIdentity = randomIdentity()
    const device = randomIdentity()
    const wire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const store = createMemoryStore()
    const server = createHub({
      identity: serverIdentity,
      store,
      transport: wire.server,
      purge: false,
      signReply: true,
    })
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: device.id,
      authenticatedHub: {
        identity: device,
        getHubDID: () => serverIdentity.id,
        createTransport: () => wire.client,
      },
    })
    onTestFinished(async () => {
      await adapter.dispose()
      await server.dispose()
      await wire.dispose()
    })
    const chain = adapter.chain
    if (chain == null) throw new Error('Missing chain')
    const genesis = hubKeyPairFromSeed(new Uint8Array(32).fill(9))
    const anchor = { genesisKey: genesis.publicKey, initialControllerKey: null }
    const secret = new Uint8Array(32).fill(11)
    const crypto = createFakeCrypto({ hubAnchor: anchor, epoch: 0 })
    const identity = await readHubIdentity({
      mls: createMemoryGroupMLS({ hubAnchor: anchor, epoch: 0, recoverySecret: secret }),
    })
    if (identity == null) throw new Error('Missing identity')
    const chainID = deriveChainID(genesis.publicKey)
    const rootKey = await crypto.hubEpochKey()
    const parent = deriveNodeID({ chainID, publicKey: rootKey.publicKey })
    const childKeys = hubKeyPairFromSeed(
      fakeEpochSecret({ epoch: 1, label: 'kumiai/hub-epoch-key/v1' }),
    )
    const child = toB64U(deriveNodeID({ chainID, publicKey: childKeys.publicKey }))
    const J = hubKeyPairFromSeed(new Uint8Array(32).fill(12))
    const signed = (
      statement: Parameters<typeof signHubStatement>[0]['statement'],
      secretKey: Uint8Array,
    ) => encodeSignedHubStatement(signHubStatement({ statement, secretKey }))
    await chain.register({
      genesisKey: genesis.publicKey,
      genesis: signed(
        {
          kind: 'genesis',
          chainID,
          rootEpoch: 0,
          rootKey: rootKey.publicKey,
          rendezvousKey: deriveRendezvousKeyPair(secret).publicKey,
          initialControllerKey: null,
          commitTag: identity.commitTag,
          rendezvousTag: identity.rendezvousTag,
        },
        genesis.secretKey,
      ),
    })
    const order: Array<string> = []
    let saved: AnchorSlot = { anchor: { epoch: 0, secret: secret.slice() }, proved: null }
    const slots = createAnchorSlotQueue({
      store: {
        load: async () => structuredClone(saved),
        save: async (slot) => {
          saved = structuredClone(slot)
          order.push('childProofSave')
        },
      },
    })
    const proofs = createHubProofManager({
      identity,
      crypto,
      hub: adapter,
      slots,
      localDID: device.id,
      now: Date.now,
      signal: new AbortController().signal,
      exportRecoverySecret: async () => secret.slice(),
    })
    await adapter.subscribe({
      subscriberDID: device.id,
      topicID: identity.rendezvousTopicID,
      proof: proofs.rendezvousProof,
    })
    const failures: Array<unknown> = []
    let connectionBlocked = false
    const connectionError = new Error('Checked connection replaced')
    const mux = createHubMux({
      hub: adapter,
      localDID: device.id,
      subscribeRetryDelaysMs: [],
      onSubscribeFailed: (failure) => failures.push(failure),
      assertPublishing: () => {
        if (connectionBlocked) throw connectionError
      },
    })
    mux.start()
    onTestFinished(() => mux.dispose())
    let installed = false
    const factory = vi.fn(async () => {
      if (!installed && refusal === 'localFactory') throw new Error('Installed proof unavailable')
      return installed ? proofs.epochProof() : proofs.rendezvousProof()
    })
    const received: Array<string> = []
    mux.onInbound({
      topicID: identity.commitTopicID,
      options: { proof: factory, requireBound: identity.chainID },
      listener: (message, ack) => {
        received.push(message.sequenceID)
        ack()
      },
    })
    await expect.poll(() => failures.length).toBe(1)
    expect(await store.getProof({ chainID: identity.chainID, did: device.id })).toMatchObject({
      rendezvous: true,
      epochProven: false,
    })
    const topicID = identity.commitTopicID
    const notAfter = Math.floor(Date.now() / 1000) + 120
    const delegation = signed(
      {
        kind: 'delegation',
        chainID,
        parent,
        delegateKey: J.publicKey,
        requesterDID: device.id,
        notAfter,
        nonce: new Uint8Array(32).fill(13),
      },
      hubKeyPairFromSeed(fakeEpochSecret({ epoch: 0, label: 'kumiai/hub-epoch-key/v1' })).secretKey,
    )
    const rotation = signed(
      {
        kind: 'rotation',
        chainID,
        parent,
        epoch: 1,
        childKey: childKeys.publicKey,
        committerDID: device.id,
        commitTopic: topicID,
        expectedHead: null,
        publishID: 'delegated-publication',
        handover: null,
      },
      J.secretKey,
    )
    const publication = {
      topicID,
      payload: new Uint8Array([21]),
      retain: 'log' as const,
      expectedHead: null,
      publishID: 'delegated-publication',
      transition: { rotation, delegation, handover: null },
    }
    let ordinaryPublishError: unknown
    try {
      await mux.publish({ topicID, payload: publication.payload, retain: 'log' })
    } catch (error) {
      ordinaryPublishError = error
    }
    expect(ordinaryPublishError).toBeDefined()
    await expect(
      mux.publish({ ...publication, transition: { rotation, delegation: null, handover: null } }),
    ).rejects.toBe(ordinaryPublishError)
    await expect(mux.fetchTopic({ topicID })).rejects.toBe(ordinaryPublishError)
    await expect(mux.bus.publish({ topicID, payload: publication.payload })).rejects.toBe(
      ordinaryPublishError,
    )
    await expect(
      mux.mailbox.publish({ senderDID: device.id, topicID, payload: publication.payload }),
    ).rejects.toBe(ordinaryPublishError)
    expect(factory).toHaveBeenCalledTimes(1)
    const oversized = new Uint8Array(Math.floor((MAX_PAYLOAD_LENGTH * 3) / 4) + 1)
    await expect(mux.publish({ ...publication, payload: oversized })).rejects.toMatchObject({
      name: 'FrameTooLargeError',
    })
    connectionBlocked = true
    await expect(mux.publish(publication)).rejects.toBe(connectionError)
    connectionBlocked = false
    await expect(
      mux.publish({
        ...publication,
        transition: { ...publication.transition, rotation: new Uint8Array([99]) },
      }),
    ).rejects.toMatchObject({ reason: 'INVALID_STATEMENT' })
    const publish = adapter.publish.bind(adapter)
    const lostAcknowledgement = new Error('Accepted delegated publish acknowledgement lost')
    vi.spyOn(adapter, 'publish').mockImplementationOnce(async (params) => {
      await publish(params)
      throw lostAcknowledgement
    })
    await expect(mux.publish(publication)).rejects.toBe(lostAcknowledgement)
    const delegatedPublish = await mux.publish(publication)
    const acceptedPosition = (
      await store.getChain({ chainID: identity.chainID, nodes: [child] })
    )?.nodes?.find((node) => node.nodeID === child)?.head
    const acceptedRecord = openRecoveryRecord({
      ...record,
      publishID: publication.publishID,
      position: delegatedPublish.sequenceID,
      identity: recoveryIdentity(publication.payload),
      fingerprint: new Uint8Array(32).fill(15),
      content: encodeRecoveryAttempt({
        ...attempt,
        epoch: 1,
        commit: publication.payload,
        delegated: {
          chainID: identity.chainID,
          parent: toB64U(parent),
          child,
          rotation,
          delegation,
          notAfter,
        },
      }),
    })
    expect(delegatedPublish.sequenceID).toBe(acceptedPosition)
    expect((await chain.info({ chainID: identity.chainID, nodes: [child] })).nodes).toEqual([
      { nodeID: child, state: 'live', adoptedChild: null, head: acceptedPosition },
    ])
    expect(await mux.publish(publication)).toEqual(delegatedPublish)
    expect(factory).toHaveBeenCalledTimes(1)
    await expect(mux.fetchTopic({ topicID })).rejects.toBe(ordinaryPublishError)
    crypto.setEpoch(1)
    installed = true
    const rearm = mux.rearmTopic
    vi.spyOn(mux, 'rearmTopic').mockImplementation((topic) => {
      order.push('rearmCommit')
      rearm(topic)
    })
    await finishAnchoredRecovery({
      record: acceptedRecord,
      proofs,
      mux,
      commitTopicID: topicID,
      signal: new AbortController().signal,
      prepare: async () => {},
      checkLifecycle: async () => {},
      buildRuntime: async () => {},
      clearRecord: async () => {},
    })
    const childProofSaveIndex = order.indexOf('childProofSave')
    const rearmIndex = order.indexOf('rearmCommit')
    expect(childProofSaveIndex).toBeGreaterThanOrEqual(0)
    expect(childProofSaveIndex).toBeLessThan(rearmIndex)
    await expect(mux.fetchTopic({ topicID, node: child })).resolves.toMatchObject({ messages: [] })
    expect(factory).toHaveBeenCalledTimes(2)
    mux.retainTopic(topicID, {
      proof: async () => {
        throw new Error('Factory replaced')
      },
    })
    mux.rearmTopic(topicID)
    expect(factory).toHaveBeenCalledTimes(2)
    const writerIdentity = randomIdentity()
    const writerWire = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    server.server.handle(writerWire.server)
    const writer = createHubLike({
      runtime: createRuntime(),
      localDID: writerIdentity.id,
      authenticatedHub: {
        identity: writerIdentity,
        getHubDID: () => serverIdentity.id,
        createTransport: () => writerWire.client,
      },
    })
    onTestFinished(async () => {
      await writer.dispose()
      await writerWire.dispose()
    })
    const writerChain = writer.chain
    if (writerChain == null) throw new Error('Missing writer chain')
    await writerChain.prove({
      proof: signed(
        {
          kind: 'proof',
          chainID,
          node: deriveNodeID({ chainID, publicKey: childKeys.publicKey }),
          audience: serverIdentity.id,
          requesterDID: writerIdentity.id,
          issuedAt: Math.floor(Date.now() / 1000),
        },
        childKeys.secretKey,
      ),
    })
    const nextKeys = hubKeyPairFromSeed(
      fakeEpochSecret({ epoch: 2, label: 'kumiai/hub-epoch-key/v1' }),
    )
    const nextRotation = signed(
      {
        kind: 'rotation',
        chainID,
        parent: deriveNodeID({ chainID, publicKey: childKeys.publicKey }),
        epoch: 2,
        childKey: nextKeys.publicKey,
        committerDID: writerIdentity.id,
        commitTopic: topicID,
        expectedHead: delegatedPublish.sequenceID,
        publishID: 'live-rotation',
        handover: null,
      },
      childKeys.secretKey,
    )
    const live = await writer.publish({
      senderDID: writerIdentity.id,
      topicID,
      payload: new Uint8Array([22]),
      retain: 'log',
      expectedHead: delegatedPublish.sequenceID,
      publishID: 'live-rotation',
      transition: { rotation: nextRotation, delegation: null, handover: null },
    })
    await expect.poll(() => received).toContain(live.sequenceID)
    await mux.dispose()
    await expect(mux.publish(publication)).rejects.toMatchObject({ name: 'PeerDisposedError' })
  },
)
