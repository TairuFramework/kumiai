import { HeadMismatchError } from '@kumiai/hub-protocol'
import { drainUntil } from '@kumiai/rpc-testing'
import { toUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { type JournalEntry, RecoveryRequiredError } from '../src/commit.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { decodeRecoveryConfirmRequest, encodeRecoveryVerdict } from '../src/recovery.js'
import { createRecoveryScheduler } from '../src/recovery-scheduler.js'
import { rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { sealMemoryRecoveryVerdict } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit } from './fixtures/peer.js'
import { readRecoveryRecord } from './fixtures/recovery-record.js'
import {
  prepareUnconfirmedRecovery,
  startUnconfirmedRecovery,
  type UnconfirmedRecoveryStart,
} from './fixtures/unconfirmed-recovery.js'

const frames = (s: UnconfirmedRecoveryStart) =>
  s.hub.published.filter((f) => f.topicID === s.topicID && f.senderDID === 'alice')

function capturePublish(s: UnconfirmedRecoveryStart) {
  const publish = s.hub.publish
  if (vi.isMockFunction(publish)) {
    const implementation = publish.getMockImplementation()
    if (implementation != null) return implementation
  }
  return publish.bind(s.hub)
}

async function settleRecovery(
  s: UnconfirmedRecoveryStart,
  { confirmed = false }: { confirmed?: boolean } = {},
) {
  const count = () =>
    s.hub.published.filter((frame) => {
      if (frame.topicID === s.topicID) return false
      return decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
    }).length
  let before = count()
  let done = false
  const settled = s.alice.peer.recover().then(
    (value) => {
      done = true
      return { value }
    },
    (error: unknown) => {
      done = true
      return { error }
    },
  )
  if (confirmed) return settled
  while (!done) {
    await drainUntil({
      done: () => done || count() > before,
      description: 'recovery confirmation or outcome',
    })
    before = count()
    const latest = s.hub.published.findLast(
      (frame) =>
        frame.senderDID === 'alice' &&
        frame.topicID === rendezvousTopic(s.recoverySecret) &&
        decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest,
    )
    if (!done && latest != null) {
      await s.bob.peer.resync()
      await drainUntil({
        done: () =>
          done ||
          s.hub.published.some(
            (frame) =>
              frame.senderDID === 'bob' &&
              frame.sequenceID > latest.sequenceID &&
              frame.topicID === rendezvousTopic(s.recoverySecret) &&
              decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
          ),
        description: 'responder verdict',
      })
    }
    if (!done) await vi.advanceTimersByTimeAsync(120)
  }
  return settled
}

type VerdictOptions = {
  s: UnconfirmedRecoveryStart
  verdict: 'superseded' | 'refused'
  reason?: 'policy' | 'binding' | 'lapse' | 'floor'
  firstOnly?: boolean
  freshRefused?: boolean
}

function injectVerdict({ s, verdict, reason = 'policy', firstOnly, freshRefused }: VerdictOptions) {
  s.restorePublish()
  const publish = capturePublish(s)
  return vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    if (params.senderDID === 'alice' && params.topicID === rendezvousTopic(s.recoverySecret)) {
      const frame = decodeHandshakeFrame(params.payload)
      if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
        const request = decodeRecoveryConfirmRequest(frame.payload)
        s.asked.push(request)
        if (!firstOnly || frames(s).length === 1) {
          const fresh = freshRefused && frames(s).length > 1
          const sealed = await sealMemoryRecoveryVerdict({
            request: request.request,
            signer: 'bob',
            verdict: {
              groupID: JSON.parse(toUTF(request.request)).groupID,
              requestID: request.requestID,
              position: request.position,
              commitDigest: request.commitDigest,
              verdict: fresh ? 'refused' : verdict,
              reason,
            },
          })
          await publish({
            senderDID: 'bob',
            topicID: params.topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.recoveryVerdict,
              payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
            }),
          })
          return publish({ ...params, topicID: `undelivered/${params.topicID}` })
        }
      }
    }
    return publish(params)
  })
}

describe('recovery publication lifetime', { concurrent: false }, () => {
  test('the recovery record is durable before the commit is published', async () => {
    const s = await prepareUnconfirmedRecovery()
    const publish = capturePublish(s)
    let observed = false
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && params.topicID === s.topicID) {
        expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.publishID).toBe(
          params.publishID,
        )
        observed = true
      }
      return publish(params)
    })
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', false)
    expect(observed).toBe(true)
    expect(frames(s)).toHaveLength(1)
  })

  test('an open recovery past the confirmation window publishes nothing more until restart', async () => {
    const s = await startUnconfirmedRecovery()
    await vi.advanceTimersByTimeAsync(10_000)
    expect(frames(s)).toHaveLength(1)
    expect(s.events.filter((e) => e.phase === 'failed')).toEqual(
      expect.arrayContaining([expect.objectContaining({ reason: 'unconfirmed' })]),
    )
    expect(
      s.events.filter((e) => e.phase === 'failed').every((e) => e.reason === 'unconfirmed'),
    ).toBe(true)
  })

  test('lanes, the scheduler and manual recovery racing an open record publish nothing new', async () => {
    const s = await startUnconfirmedRecovery()
    const scheduler = createRecoveryScheduler({
      recover: () => s.alice.peer.recover(),
      monotonicNow: () => performance.now(),
    })
    const work = Promise.all([
      s.alice.peer.replay(),
      s.alice.peer.resync(),
      ...Array.from({ length: 3 }, () => s.alice.peer.recover()),
    ])
    scheduler.report({ groupID: 'g', reason: 'x' })
    const commit = expect(
      s.alice.peer.commit({ build: buildLedgerCommit({ member: s.alice, tokens: ['t'] }) }),
    ).rejects.toBeInstanceOf(RecoveryRequiredError)
    await vi.advanceTimersByTimeAsync(600)
    await work
    await commit
    scheduler.dispose()
    expect(frames(s)).toHaveLength(1)
  })

  test('a failing record write stops recovery before publishing', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.alice.recoveryJournal?.failNext('put')
    expect(await settleRecovery(s)).toHaveProperty('error')
    expect(s.events).toContainEqual(expect.objectContaining({ phase: 'failed', reason: 'error' }))
    expect(frames(s)).toHaveLength(0)
    await settleRecovery(s)
    expect(frames(s)).toHaveLength(1)
  })

  test('a failing published marker stops before confirmation and the retry reuses the commit', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.alice.recoveryJournal?.failNext('markPublished')
    expect(await settleRecovery(s)).toHaveProperty('error')
    expect(s.confirmations()).toBe(0)
    expect(s.events).toContainEqual(expect.objectContaining({ phase: 'failed', reason: 'error' }))
    s.restorePublish()
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', true)
    expect(frames(s)).toHaveLength(1)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
  })

  test('a publish error keeps the record and the retry reuses its publication', async () => {
    const s = await prepareUnconfirmedRecovery()
    const publish = capturePublish(s)
    let failed = false
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      const result = await publish(params)
      if (!failed && params.senderDID === 'alice' && params.topicID === s.topicID) {
        failed = true
        throw new Error('socket closed')
      }
      return result
    })
    expect(await settleRecovery(s)).toHaveProperty('error')
    const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(record).toMatchObject({ publishID: expect.any(String) })
    s.restorePublish()
    const retryPublish = capturePublish(s)
    let retriedPosition: string | undefined
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      const result = await retryPublish(params)
      if (params.senderDID === 'alice' && params.topicID === s.topicID) {
        expect(params.publishID).toBe(record?.publishID)
        expect(params.expectedHead).toBe(record?.attempt.expectedHead)
        retriedPosition = result.sequenceID
      }
      return result
    })
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', true)
    expect(retriedPosition).toBe(frames(s)[0]?.sequenceID)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
    expect(frames(s)).toHaveLength(1)
  })

  test('a failing clear after adoption still succeeds and clears on the next lane', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    const clear = s.alice.recoveryJournal?.clear.bind(s.alice.recoveryJournal)
    let clearedAtEpoch: number | undefined
    if (clear != null && s.alice.recoveryJournal != null) {
      vi.spyOn(s.alice.recoveryJournal, 'clear').mockImplementation(async (publishID) => {
        clearedAtEpoch = s.alice.mls.epoch()
        await clear(publishID)
      })
    }
    s.alice.recoveryJournal?.failNext('clear')
    expect(await settleRecovery(s, { confirmed: true })).toHaveProperty('value.advanced', true)
    expect(s.events).toContainEqual(expect.objectContaining({ phase: 'succeeded' }))
    const adopted = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(adopted).toBeTruthy()
    expect(clearedAtEpoch).toBe(adopted?.attempt.epoch)
    await s.alice.peer.replay()
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
  })

  test('an authoritative superseded verdict abandons the commit and allows one fresh publication', async () => {
    const s = await prepareUnconfirmedRecovery()
    const spy = injectVerdict({ s, verdict: 'superseded', firstOnly: true })
    let freshIn: string | null | undefined
    const publish = spy.getMockImplementation()
    spy.mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && params.topicID === s.topicID && frames(s).length === 1) {
        freshIn = readRecoveryRecord(s.alice.recoveryJournal?.record())?.attempt.freshIn
      }
      if (publish == null) throw new Error('Missing publication transport')
      return publish(params)
    })
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', true)
    expect(frames(s)).toHaveLength(2)
    expect(freshIn).toEqual(expect.any(String))
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
  })

  test('a superseded fresh publication publishes no third commit', async () => {
    const s = await prepareUnconfirmedRecovery()
    injectVerdict({ s, verdict: 'superseded' })
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', false)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      attempt: { freshIn: expect.any(String) },
    })
    await settleRecovery(s)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(frames(s)).toHaveLength(2)
    expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'unconfirmed' })
  })

  test('a refused fresh publication followed by manual recover publishes nothing more', async () => {
    const s = await prepareUnconfirmedRecovery()
    injectVerdict({ s, verdict: 'superseded', freshRefused: true })
    await settleRecovery(s)
    expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'refused' })
    await settleRecovery(s)
    expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'unconfirmed' })
    expect(frames(s)).toHaveLength(2)
  })

  test.each(['binding', 'lapse', 'floor'] as const)(
    'a renewal refusal marks the record abandoned before the binding is dropped: %s',
    async (reason) => {
      const s = await prepareUnconfirmedRecovery()
      injectVerdict({ s, verdict: 'refused', reason })
      await settleRecovery(s)
      expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'renewal-required' })
      expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toMatchObject({
        abandoned: true,
      })
      expect(frames(s)).toHaveLength(1)
    },
  )

  test.each(['binding', 'lapse', 'floor', 'policy'] as const)(
    'a refusal with a failed abandon marker keeps the record open: %s',
    async (reason) => {
      const s = await prepareUnconfirmedRecovery()
      injectVerdict({ s, verdict: 'refused', reason })
      s.alice.recoveryJournal?.failNext('markAbandoned')
      expect(await settleRecovery(s)).toHaveProperty('error')
      expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'error' })
      expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.abandoned).toBe(false)
      if (reason !== 'policy') {
        await settleRecovery(s)
        expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'renewal-required' })
        expect(new Set(s.asked.map((r) => `${r.position}/${r.commitDigest}`)).size).toBe(1)
      }
      expect(frames(s)).toHaveLength(1)
    },
  )

  test('a failed revalidation after confirmation keeps the candidate and publishes nothing', async () => {
    const journal = createMemoryCommitJournal()
    let armed = false
    let reads = 0
    const entry: JournalEntry = {
      publishID: 'held-elsewhere',
      expectedHead: null,
      epoch: 1,
      commit: new Uint8Array([1]),
      journal: new Uint8Array([1]),
      tokens: [],
      bodies: [],
      kind: 'ledger',
    }
    const heldOnce = {
      ...journal,
      async get() {
        if (!armed) return journal.get()
        armed = false
        reads += 1
        return entry
      },
      armedReads: () => reads,
    }
    const s = await prepareUnconfirmedRecovery({ journal: heldOnce })
    s.restorePublish()
    const publish = capturePublish(s)
    let arm = true
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (params.topicID === rendezvousTopic(s.recoverySecret)) {
        const frame = decodeHandshakeFrame(params.payload)
        if (params.senderDID === 'bob' && frame.kind === HANDSHAKE_KIND.recoveryVerdict && arm) {
          arm = false
          armed = true
        }
        if (params.senderDID === 'alice' && frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
          s.asked.push(decodeRecoveryConfirmRequest(frame.payload))
        }
      }
      return publish(params)
    })
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', false)
    expect(heldOnce.armedReads()).toBe(1)
    expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'unconfirmed' })
    const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(record).toMatchObject({ fingerprint: expect.any(Uint8Array) })
    expect(record?.abandoned).toBe(false)
    expect(frames(s)).toHaveLength(1)
    expect(await settleRecovery(s)).toHaveProperty('value.advanced', true)
    expect(new Set(s.asked.map((r) => `${r.position}/${r.commitDigest}`)).size).toBe(1)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
    expect(s.alice.mls.epoch()).toBe(record?.attempt.epoch)
    expect(frames(s)).toHaveLength(1)
  })

  test.each([
    { retry: false, outcome: 'found' },
    { retry: false, outcome: 'absent' },
    { retry: false, outcome: 'open' },
    { retry: true, outcome: 'found' },
    { retry: true, outcome: 'absent' },
    { retry: true, outcome: 'open' },
  ])(
    'head mismatch retains the publication identity: $outcome on retry=$retry',
    async ({ retry, outcome }) => {
      const s = await prepareUnconfirmedRecovery()
      const publish = capturePublish(s)
      let calls = 0
      vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
        if (params.senderDID !== 'alice' || params.topicID !== s.topicID) return publish(params)
        calls += 1
        if (retry && calls === 1) throw new Error('socket closed')
        if (outcome === 'found') await publish(params)
        if (outcome === 'open') {
          const other = await publishCommit({
            hub: s.hub,
            senderDID: 'carol',
            recoverySecret: s.recoverySecret,
            epoch: 1,
            entries: [],
            expectedHead: null,
          })
          s.hub.trim(s.topicID, `${other.sequenceID}z`)
        }
        throw new HeadMismatchError('head changed')
      })
      if (retry) expect(await settleRecovery(s)).toHaveProperty('error')
      const before = readRecoveryRecord(s.alice.recoveryJournal?.record())?.publishID
      await settleRecovery(s)
      const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
      expect(record).toBeTruthy()
      if (retry) expect(record?.publishID).toBe(before)
      expect(record?.abandoned).toBe(false)
      expect(s.events.at(-1)).toMatchObject({ phase: 'failed', reason: 'unconfirmed' })
      if (outcome === 'found') {
        expect(record).toMatchObject({
          position: frames(s)[0]?.sequenceID,
          fingerprint: expect.any(Uint8Array),
        })
        const askedBefore = s.confirmations()
        const next = s.alice.peer.recover()
        await drainUntil({
          done: () => s.confirmations() > askedBefore,
          description: 'same commit reconfirmed',
        })
        await vi.advanceTimersByTimeAsync(600)
        await next
      }
      expect(frames(s).length).toBeLessThanOrEqual(1)
    },
  )

  test('repeated clear failures never let the old clear touch the next recovery record', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    s.alice.recoveryJournal?.failNext('clear')
    expect(await settleRecovery(s, { confirmed: true })).toHaveProperty('value.advanced', true)
    const old = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(old).toBeTruthy()
    s.alice.recoveryJournal?.failNext('clear')
    await expect(
      s.alice.peer.commit({ build: buildLedgerCommit({ member: s.alice, tokens: ['t'] }) }),
    ).resolves.toBeDefined()
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.publishID).toBe(old?.publishID)
    const latest = s.hub.published.at(-1)?.sequenceID
    if (latest == null) throw new Error('Missing publication history')
    s.hub.hideFrom('bob', String(Number(latest) + 1).padStart(12, '0'))
    await publishCommit({
      hub: s.hub,
      senderDID: 'alice',
      committerDID: 'carol',
      recoverySecret: s.recoverySecret,
      epoch: 2,
      entries: ['fork'],
    })
    s.alice.recoveryJournal?.failNext('clear')
    await expect(s.alice.peer.recover()).rejects.toThrow('Recovery publication clear is pending')
    expect(frames(s)).toHaveLength(3)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.publishID).toBe(old?.publishID)
    const publish = capturePublish(s)
    vi.spyOn(s.hub, 'publish').mockImplementation((params) => {
      if (
        params.senderDID === 'alice' &&
        params.topicID === rendezvousTopic(s.recoverySecret) &&
        decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
      ) {
        return publish({ ...params, topicID: `undelivered/${params.topicID}` })
      }
      return publish(params)
    })
    await settleRecovery(s)
    const replacement = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(replacement?.publishID).not.toBe(old?.publishID)
    expect(frames(s)).toHaveLength(4)
    expect(s.alice.recoveryJournal?.trace().filter((t) => t.startsWith('clear:'))).toEqual([
      `clear:${old?.publishID}`,
    ])
    if (old != null) await s.alice.recoveryJournal?.clear(old.publishID)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.publishID).toBe(
      replacement?.publishID,
    )
  })

  test('a lost head race clears the record before a fresh publication', async () => {
    const s = await prepareUnconfirmedRecovery()
    const fetch = s.hub.fetchTopic.bind(s.hub)
    let raced = false
    vi.spyOn(s.hub, 'fetchTopic').mockImplementation(async (params) => {
      const page = await fetch(params)
      if (
        !raced &&
        params.subscriberDID === 'alice' &&
        params.topicID === s.topicID &&
        params.limit === 1
      ) {
        raced = true
        await publishCommit({
          hub: s.hub,
          senderDID: 'bob',
          recoverySecret: s.recoverySecret,
          epoch: 1,
          entries: ['race'],
          expectedHead: null,
        })
      }
      return page
    })
    await settleRecovery(s)
    expect(raced).toBe(true)
    expect(frames(s)).toHaveLength(1)
    const trace = s.alice.recoveryJournal?.trace() ?? []
    const puts = trace.filter((t) => t.startsWith('put:'))
    expect(puts).toHaveLength(2)
    expect(trace.indexOf(puts[1] ?? '')).toBeGreaterThan(
      trace.indexOf(`clear:${puts[0]?.slice(4)}`),
    )
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.abandoned).toBe(false)
  })
})
