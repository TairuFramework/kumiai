import type { HubErrorReason } from '@kumiai/hub-protocol'
import { HubErrors } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { recoveryAdoptionFingerprint } from '../src/recovery-journal.js'
import { decodeOwedIntent, encodeOwedIntent, RecoveryRecordError } from '../src/recovery-record.js'
import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'
import { publishCommit } from './fixtures/commits.js'
import { chainInfo, delegatedPeers } from './fixtures/delegated-recovery.js'

const failure = (reason: HubErrorReason) => HubErrors.create(reason)
const live = ({ nodes }: { nodes?: Array<string> }) =>
  chainInfo(
    (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: null, adoptedChild: null })),
  )

async function storedAttempt(accepted = false, distinctChildren = false) {
  const s = await delegatedPeers({ owed: ['role:carol=admin'], distinctChildren })
  s.lookups.push(live)
  if (accepted) s.alice.recoveryJournal.crashAt({ method: 'markPublished', applied: false })
  s.publications.push(accepted ? '001' : failure('RATE_LIMITED'))
  await expect(s.finish()).rejects.toThrow()
  const stored = s.alice.recoveryJournal.record()
  if (stored == null) throw new Error('Missing stored attempt')
  s.calls.length = 0
  s.refuseCommitReads()
  return { s, stored }
}

test('restart replays the exact signed bytes before any other hub call', async () => {
  const { s, stored } = await storedAttempt()
  s.publications.push('001')
  await s.restart()
  await s.alice.peer.replay()
  expect(s.published).toHaveLength(2)
  expect(s.published[1]).toEqual(s.published[0])
  expect(s.calls[0]).toEqual({ publication: s.published[1] })
  expect(s.alice.recoveryJournal.record()).toMatchObject({
    publishID: stored.publishID,
    position: '001',
    abandoned: true,
  })
})

test('restart after notAfter completes the replay of an accepted attempt', async () => {
  const { s } = await storedAttempt(true)
  await s.alice.peer.dispose()
  vi.setSystemTime(Date.now() + 601_000)
  s.publications.push('001')
  await s.restart()
  await s.alice.peer.replay()
  expect(s.published).toHaveLength(2)
  expect(s.alice.recoveryJournal.record()).toMatchObject({ position: '001', abandoned: true })
})

test('a record with a position is not published again', async () => {
  const { s, stored } = await storedAttempt()
  await s.alice.recoveryJournal.markPublished({
    publishID: stored.publishID,
    position: '001',
    fingerprint: new Uint8Array(32),
  })
  await s.restart()
  await s.alice.peer.replay()
  expect(s.published).toHaveLength(1)
  expect(s.alice.recoveryJournal.record()).toMatchObject({ position: '001', abandoned: true })
})

test('an unknown content version blocks recovery with the publishID', async () => {
  const { s, stored } = await storedAttempt()
  vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
    ...stored,
    content: new Uint8Array([99]),
  })
  await s.restart()
  await expect(s.alice.peer.replay()).resolves.toBeDefined()
  await expect(s.finish()).rejects.toMatchObject({
    name: 'RecoveryRecordError',
    publishID: stored.publishID,
  })
  expect(s.published).toHaveLength(1)
})

test('a malformed intent blocks recovery and is never overwritten', async () => {
  const s = await delegatedPeers()
  await s.alice.peer.dispose()
  await s.alice.recoveryJournal.putIntent(new Uint8Array([99]))
  await s.restart()
  await expect(s.alice.peer.replay()).resolves.toBeDefined()
  await expect(s.finish()).rejects.toMatchObject({ name: 'RecoveryRecordError', publishID: null })
  expect(s.alice.recoveryJournal.intent()).toEqual(new Uint8Array([99]))
  await s.alice.recoveryJournal.putIntent(
    encodeOwedIntent({ owed: ['restored'], awaitingBootstrap: null }),
  )
  expect((await s.alice.peer.replay()).reenact).toEqual(['restored'])
})

test.each(['SUPERSEDED', 'HEAD_MISMATCH', 'INVALID_STATEMENT'] as const)(
  'a refused stored attempt keeps the intent and clears the row: %s',
  async (reason) => {
    const { s, stored } = await storedAttempt()
    await s.alice.peer.dispose()
    await s.alice.recoveryJournal.putIntent(awaitingIntent(stored.publishID))
    const clear = s.alice.recoveryJournal.clear.bind(s.alice.recoveryJournal)
    vi.spyOn(s.alice.recoveryJournal, 'clear').mockImplementation(async (publishID) => {
      expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array())).toEqual({
        owed: [],
        inFlight: ['role:carol=admin'],
        awaitingBootstrap: null,
      })
      await clear(publishID)
    })
    s.publications.push(failure(reason))
    if (reason === 'INVALID_STATEMENT')
      s.lookups.push(({ nodes }) =>
        chainInfo(
          (nodes ?? []).map((nodeID) => ({ nodeID, state: null, head: null, adoptedChild: null })),
        ),
      )
    await s.restart()
    await s.alice.peer.replay()
    expect(s.alice.recoveryJournal.record()).toBeNull()
    expect(s.alice.recoveryJournal.trace()).toContain(`clear:${stored.publishID}`)
    expect(s.alice.recoveryJournal.trace()).not.toContain(`markAbandoned:${stored.publishID}`)
    s.setReply(false)
    await s.finish()
    expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array()).inFlight).toEqual(
      ['role:carol=admin'],
    )
  },
)

test('a release between the read and the write of a refused stored attempt stays in effect', async () => {
  const { s, stored } = await storedAttempt()
  await s.alice.peer.dispose()
  const journal = s.alice.recoveryJournal
  await journal.putIntent(awaitingIntent(stored.publishID, ['released', 'kept']))
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  s.lookups.push(new Error('lookup unavailable'), new Error('lookup unavailable'))
  await s.restart()
  await expect(s.alice.peer.replay()).rejects.toThrow('lookup unavailable')
  expect(journal.record()).toEqual(stored)
  s.publications.length = 0
  s.publications.push(failure('SUPERSEDED'))
  const getRecord = journal.get.bind(journal)
  const getIntent = journal.getIntent.bind(journal)
  let release: Promise<void> | undefined
  vi.spyOn(journal, 'get')
    .mockImplementationOnce(getRecord)
    .mockImplementationOnce(async () => {
      vi.spyOn(journal, 'putIntent').mockRejectedValueOnce(new Error('disk full'))
      await expect(s.alice.peer.releaseReenact(['released'])).rejects.toThrow('disk full')
      vi.spyOn(journal, 'getIntent').mockImplementationOnce(async () => {
        release = s.alice.peer.releaseReenact(['released'])
        return await getIntent()
      })
      return await getRecord()
    })
  await s.alice.peer.replay()
  expect(release).toBeDefined()
  await release
  expect(journal.record()).toBeNull()
  expect(decodeOwedIntent(journal.intent() ?? new Uint8Array())).toEqual({
    owed: ['kept'],
    inFlight: ['role:carol=admin'],
    awaitingBootstrap: null,
  })
})

test('a failed lookup keeps the record', async () => {
  const { s, stored } = await storedAttempt()
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  s.lookups.push(new Error('lookup unavailable'), new Error('lookup unavailable'))
  await s.restart()
  await expect(s.alice.peer.replay()).rejects.toThrow('lookup unavailable')
  expect(s.alice.recoveryJournal.record()).toEqual(stored)
})

test('an invalid statement whose child is this attempt resolves on the second replay', async () => {
  const { s } = await storedAttempt()
  s.publications.push(failure('INVALID_STATEMENT'), '001')
  s.lookups.push(live)
  await s.restart()
  await s.alice.peer.replay()
  expect(s.published).toHaveLength(3)
  expect(s.published[2]).toEqual(s.published[1])
  expect(s.alice.recoveryJournal.record()).toMatchObject({ position: '001', abandoned: true })
})

test('a consistency error blocks recovery, keeps the record and suppresses automatic retries', async () => {
  const { s, stored } = await storedAttempt()
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  s.lookups.push(live)
  await s.restart()
  await expect(s.alice.peer.replay()).resolves.toBeDefined()
  expect(s.published).toHaveLength(3)
  expect(s.alice.recoveryJournal.record()).toEqual(stored)
  const recoveryCalls = () =>
    s.calls.filter((call) => typeof call !== 'object' || call == null || !('refusedRead' in call))
  const calls = recoveryCalls()
  const requests = [...s.requests]
  await s.alice.peer.replay()
  await vi.advanceTimersByTimeAsync(65_000)
  expect(recoveryCalls()).toEqual(calls)
  expect(s.requests).toEqual(requests)
  expect(new Set(s.refusedReads)).toEqual(new Set([s.topic]))
  s.publications.push('001')
  s.setReply(false)
  await s.finish()
  expect(s.published[3]).toEqual(s.published[0])
  expect(s.alice.recoveryJournal.record()).toMatchObject({ abandoned: true })
})

test('removing a malformed record lifts the block without a restart', async () => {
  const { s, stored } = await storedAttempt()
  const get = vi
    .spyOn(s.alice.recoveryJournal, 'get')
    .mockResolvedValue({ ...stored, content: new Uint8Array([99]) })
  await s.restart()
  await s.alice.peer.replay()
  await expect(s.finish()).rejects.toMatchObject({ name: 'RecoveryRecordError' })
  get.mockResolvedValue(null)
  s.setReply(false)
  await expect(s.finish()).resolves.toMatchObject({ advanced: false })
})

test('with a malformed record and a malformed intent, repairing one keeps the other block', async () => {
  const { s, stored } = await storedAttempt()
  const get = vi
    .spyOn(s.alice.recoveryJournal, 'get')
    .mockResolvedValue({ ...stored, content: new Uint8Array([99]) })
  await s.alice.peer.dispose()
  await s.alice.recoveryJournal.putIntent(new Uint8Array([99]))
  await s.restart()
  await s.alice.peer.replay()
  await expect(s.finish()).rejects.toMatchObject({ publishID: stored.publishID })
  get.mockResolvedValue(null)
  await s.alice.peer.replay()
  await expect(s.finish()).rejects.toMatchObject({ name: 'RecoveryRecordError', publishID: null })
  expect(s.alice.recoveryJournal.intent()).toEqual(new Uint8Array([99]))
  await s.alice.recoveryJournal.clearIntent()
  s.setReply(false)
  await expect(s.finish()).resolves.toMatchObject({ advanced: false })
})

test('a malformed envelope blocks recovery without a publish or an abandonment', async () => {
  const { s, stored } = await storedAttempt()
  vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
    ...stored,
    identity: new Uint8Array(1),
  })
  await s.restart()
  await s.alice.peer.replay()
  await expect(s.finish()).rejects.toMatchObject({ name: 'RecoveryRecordError' })
  await vi.advanceTimersByTimeAsync(65_000)
  expect(s.published).toHaveLength(1)
  expect(await s.alice.recoveryJournal.abandoned()).toEqual([])
})

test('a stored delegated attempt without a chain capability refuses configuration before replay', async () => {
  const { s, stored } = await storedAttempt()
  const unsupported: LogHub = s.hub
  delete unsupported.chain
  await s.restart()
  await expect(s.alice.peer.replay()).rejects.toMatchObject({
    name: 'HubActivationError',
    phase: 'configuration',
  })
  expect(s.alice.recoveryJournal.record()).toEqual(stored)
  expect(s.published).toHaveLength(1)
  expect(s.calls).toEqual([])
})

test('restart abandons an accepted attempt then publishes against the current parent head', async () => {
  const { s } = await storedAttempt(false, true)
  s.publications.push('001')
  await s.restart()
  await s.alice.peer.replay()
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: 'live', head: '001', adoptedChild: null })),
    ),
  )
  s.publications.push('002')
  await s.finish()
  expect(s.published[2]?.expectedHead).toBe('001')
  expect(s.published[2]?.publishID).not.toBe(s.published[0]?.publishID)
})

test('a put that stores and rejects is replayed after the candidate is discarded', async () => {
  const s = await delegatedPeers()
  s.lookups.push(live)
  const journal = s.alice.recoveryJournal
  journal.crashAt({ method: 'put', applied: true })
  await expect(s.finish()).rejects.toThrow('crashed')
  expect(s.published).toHaveLength(0)
  journal.revive()
  s.publications.push('001')
  s.setReply(false)
  await s.finish()
  expect(s.published).toHaveLength(1)
  expect(journal.record()).toMatchObject({ abandoned: true, position: '001' })
})

test('an accepted attempt with a matching fingerprint completes adoption', async () => {
  const { s, stored } = await storedAttempt(true)
  s.alice.recoveryJournal.revive()
  const candidate = s.candidate
  if (candidate == null) throw new Error('Missing candidate')
  const key = await candidate.confirmationKey({
    position: '001',
    commitDigest: toB64U(stored.identity),
  })
  await s.alice.recoveryJournal.markPublished({
    publishID: stored.publishID,
    position: '001',
    fingerprint: recoveryAdoptionFingerprint(key),
  })
  key.fill(0)
  await candidate.onAccepted()
  await s.restart()
  await s.alice.peer.replay()
  expect(s.alice.recoveryJournal.record()).toBeNull()
  expect(s.alice.mls.epoch()).toBe(2)
  expect(s.published).toHaveLength(1)
})

test.each(['record', 'intent', 'consistency'] as const)(
  'a %s block lets incoming commits apply',
  async (source) => {
    const { s, stored } = await storedAttempt()
    if (source === 'record')
      vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
        ...stored,
        content: new Uint8Array([99]),
      })
    if (source === 'intent') {
      await s.alice.peer.dispose()
      await s.alice.recoveryJournal.putIntent(new Uint8Array([99]))
    }
    if (source === 'consistency') {
      s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
      s.lookups.push(live)
    }
    await s.restart()
    await s.alice.peer.replay()
    s.allowCommitReads()
    await publishCommit({
      hubAnchor: s.hubAnchor,
      hub: s.hub,
      senderDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(0x93),
      epoch: 1,
    })
    await s.alice.peer.resync()
    expect(s.alice.mls.epoch()).toBe(2)
    expect(s.alice.recoveryJournal.record()).toEqual(stored)
  },
)

test('repairing an intent keeps the malformed record block', async () => {
  const { s, stored } = await storedAttempt()
  vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
    ...stored,
    content: new Uint8Array([99]),
  })
  await s.alice.peer.dispose()
  await s.alice.recoveryJournal.putIntent(new Uint8Array([99]))
  await s.restart()
  await s.alice.peer.replay()
  await s.alice.recoveryJournal.clearIntent()
  await s.alice.peer.replay()
  await expect(s.finish()).rejects.toMatchObject({ publishID: stored.publishID })
  expect(s.published).toHaveLength(1)
})

test('an expired attempt the hub never accepted is cleared with intent retained', async () => {
  const { s, stored } = await storedAttempt()
  await s.alice.peer.dispose()
  await s.alice.recoveryJournal.putIntent(awaitingIntent(stored.publishID))
  vi.setSystemTime(Date.now() + 601_000)
  s.publications.push(failure('INVALID_STATEMENT'))
  s.lookups.push(({ nodes }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: null, head: null, adoptedChild: null })),
    ),
  )
  const clear = s.alice.recoveryJournal.clear.bind(s.alice.recoveryJournal)
  let retained = false
  vi.spyOn(s.alice.recoveryJournal, 'clear').mockImplementation(async (publishID) => {
    expect(publishID).toBe(stored.publishID)
    expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array())).toEqual({
      owed: [],
      inFlight: ['role:carol=admin'],
      awaitingBootstrap: null,
    })
    retained = true
    await clear(publishID)
  })
  await s.restart()
  await s.alice.peer.replay()
  expect(retained).toBe(true)
  s.setReply(false)
  await s.finish()
  expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array()).inFlight).toEqual([
    'role:carol=admin',
  ])
  expect(s.alice.recoveryJournal.record()).toBeNull()
  expect(s.refusedReads.length).toBeGreaterThan(0)
})

test('removing the row lifts a consistency block without recover', async () => {
  const { s, stored } = await storedAttempt()
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  s.lookups.push(live)
  await s.restart()
  await s.alice.peer.replay()
  await s.alice.recoveryJournal.clear(stored.publishID)
  await s.alice.peer.replay()
  expect(s.alice.recoveryJournal.record()).toBeNull()
  expect(s.published).toHaveLength(3)
})

function awaitingIntent(publishID: string, owed: Array<string> = []) {
  return encodeOwedIntent({
    owed,
    awaitingBootstrap: {
      publishID,
      attemptID: 'stored-attempt',
      trigger: 'consumer',
      entries: ['role:carol=admin'],
    },
  })
}

test.each(['record', 'envelope', 'consistency', 'unanchored'] as const)(
  'an awaiting intent stays byte-identical under a %s block until the row is removed',
  async (source) => {
    const { s, stored } = await storedAttempt()
    const intent = awaitingIntent(stored.publishID)
    await s.alice.peer.dispose()
    await s.alice.recoveryJournal.putIntent(intent)
    const get = vi.spyOn(s.alice.recoveryJournal, 'get')
    if (source === 'record' || source === 'unanchored')
      get.mockResolvedValue({ ...stored, content: new Uint8Array([99]) })
    if (source === 'envelope') get.mockResolvedValue({ ...stored, identity: new Uint8Array(1) })
    if (source === 'consistency') {
      s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
      s.lookups.push(live)
    }
    if (source === 'unanchored') vi.spyOn(s.alice.mls, 'hubAnchor').mockResolvedValue(null)
    await s.restart()
    s.allowCommitReads()
    await publishCommit({
      hubAnchor: s.hubAnchor,
      hub: s.hub,
      senderDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(0x93),
      epoch: 1,
    })
    await s.alice.peer.resync()
    expect(s.alice.mls.epoch()).toBe(2)
    expect((await s.alice.peer.replay()).reenact ?? []).toEqual([])
    expect(s.alice.recoveryJournal.intent()).toEqual(intent)
    get.mockResolvedValue(null)
    expect((await s.alice.peer.replay()).reenact).toEqual(['role:carol=admin'])
    expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array())).toEqual({
      owed: ['role:carol=admin'],
      awaitingBootstrap: null,
    })
  },
)

test('entries owed before a blocked attempt are still returned while its own entries wait', async () => {
  const { s, stored } = await storedAttempt()
  await s.alice.peer.dispose()
  const { awaitingBootstrap } = decodeOwedIntent(awaitingIntent(stored.publishID))
  await s.alice.recoveryJournal.putIntent(
    encodeOwedIntent({ owed: ['role:dave=admin'], awaitingBootstrap }),
  )
  vi.spyOn(s.alice.recoveryJournal, 'get').mockResolvedValue({
    ...stored,
    content: new Uint8Array([99]),
  })
  await s.restart()
  expect((await s.alice.peer.replay()).reenact).toEqual(['role:dave=admin'])
  expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array())).toEqual({
    owed: ['role:dave=admin'],
    awaitingBootstrap,
  })
  expect((await s.alice.peer.replay()).reenact).toBeUndefined()
})

test('clearing consistency in recover preserves the unresolved publication until reconciliation', async () => {
  const { s, stored } = await storedAttempt()
  await s.alice.peer.dispose()
  const intent = awaitingIntent(stored.publishID)
  await s.alice.recoveryJournal.putIntent(intent)
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  s.lookups.push(live)
  await s.restart()
  await s.alice.peer.replay()
  let release: () => void = () => {}
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let recovery: Promise<unknown> | undefined
  const complete = s.alice.mls.isLedgerComplete.bind(s.alice.mls)
  const anchor = s.alice.mls.hubAnchor.bind(s.alice.mls)
  vi.spyOn(s.alice.mls, 'isLedgerComplete').mockImplementationOnce(async () => {
    vi.spyOn(s.alice.mls, 'hubAnchor').mockImplementationOnce(async () => {
      await gate
      return anchor()
    })
    recovery = s.alice.peer.recover().catch((error: unknown) => error)
    return complete()
  })
  expect((await s.alice.peer.replay()).reenact ?? []).toEqual([])
  expect(s.alice.recoveryJournal.intent()).toEqual(intent)
  await s.alice.recoveryJournal.clear(stored.publishID)
  s.setReply(false)
  release()
  await vi.advanceTimersByTimeAsync(1000)
  await recovery
  expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array())).toEqual({
    owed: ['role:carol=admin'],
    awaitingBootstrap: null,
  })
})

test('a record error during live adoption retries without discarding the candidate or blocking commits', async () => {
  const s = await delegatedPeers()
  s.lookups.push(live)
  s.publications.push('0000000000000000')
  s.verdicts.push('confirmed')
  vi.spyOn(s.alice.recoveryJournal, 'putIntent').mockRejectedValueOnce(
    new RecoveryRecordError({ publishID: null, cause: new Error('intent unavailable') }),
  )
  await expect(s.finish()).rejects.toMatchObject({ name: 'RecoveryRecordError' })
  const discard = s.candidateDiscards[0]?.discard
  expect(discard).not.toHaveBeenCalled()
  await expect(s.alice.peer.replay()).resolves.toBeDefined()
  expect(s.alice.recoveryJournal.record()).toBeNull()
  expect(s.alice.mls.epoch()).toBe(2)
  await publishCommit({
    hubAnchor: s.hubAnchor,
    hub: s.hub,
    senderDID: 'bob',
    recoverySecret: new Uint8Array(32).fill(0x93),
    epoch: 2,
    expectedHead: '0000000000000000',
  })
  await s.alice.peer.resync()
  expect(s.alice.mls.epoch()).toBe(3)
})

test('a stored attempt never sent before expiry is refused and the next recovery starts fresh', async () => {
  const s = await delegatedPeers()
  s.lookups.push(live)
  s.alice.recoveryJournal.crashAt({ method: 'put', applied: true })
  await expect(s.finish()).rejects.toThrow('crashed')
  const stored = s.alice.recoveryJournal.record()
  if (stored == null) throw new Error('Missing record')
  await s.alice.peer.dispose()
  s.alice.recoveryJournal.revive()
  await s.alice.recoveryJournal.putIntent(awaitingIntent(stored.publishID))
  vi.setSystemTime(Date.now() + 601_000)
  s.publications.push(failure('INVALID_STATEMENT'), failure('INVALID_STATEMENT'))
  const absent = ({ nodes }: { nodes?: Array<string> }) =>
    chainInfo(
      (nodes ?? []).map((nodeID) => ({ nodeID, state: null, head: null, adoptedChild: null })),
    )
  s.lookups.push(absent, absent)
  vi.spyOn(s.alice.recoveryJournal, 'clear').mockRejectedValueOnce(new Error('clear unavailable'))
  await s.restart()
  await s.alice.peer.replay()
  expect(s.alice.recoveryJournal.record()).toBeNull()
  expect(decodeOwedIntent(s.alice.recoveryJournal.intent() ?? new Uint8Array()).inFlight).toEqual([
    'role:carol=admin',
  ])
  s.lookups.push(live)
  s.publications.push('002')
  await s.finish()
  expect(s.published[0]?.publishID).toBe(stored.publishID)
  expect(s.published[1]).toEqual(s.published[0])
  expect(s.published[2]?.publishID).not.toBe(stored.publishID)
})

test.each(['missing', 'mismatched', 'matching'] as const)(
  'private recovery restart uses the installed fingerprint: %s',
  async (fingerprint) => {
    const f = await recoveryFlowFixture()
    f.hooks.prepare = async () => {
      throw new Error('Stopped after durable proof')
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Stopped after durable proof')
    const saved = f.journal.record()
    if (saved == null) throw new Error('Missing durable attempt')
    const get = f.journal.get.bind(f.journal)
    if (fingerprint !== 'matching')
      vi.spyOn(f.journal, 'get').mockImplementation(async () => {
        const row = await get()
        return row == null
          ? null
          : { ...row, fingerprint: fingerprint === 'missing' ? null : new Uint8Array(32) }
      })
    f.hooks.prepare = async () => {}
    const reopened = f.reopen()
    const before = f.order.length
    expect(await reopened.flow.resume()).toBe(fingerprint === 'matching')
    if (fingerprint === 'matching') {
      expect(f.journal.record()).toBeNull()
      expect(f.order.slice(before)).not.toContain('publish')
      expect(f.adopted).toHaveBeenCalledOnce()
    } else {
      expect(f.journal.record()?.abandoned).toBe(true)
      const abandonIndex = f.journal.trace().indexOf(`markAbandoned:${saved.publishID}`)
      expect(abandonIndex).toBeGreaterThan(-1)
      expect(f.order.slice(before)).not.toContain('prove')
      expect(f.freshRequests).toHaveLength(1)
      const intent = decodeOwedIntent(f.journal.intent() ?? new Uint8Array())
      expect(intent.inFlight).toEqual(['role:carol=admin'])
    }
    expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
  },
)

test('private recovery replays accepted bytes before expiry nonce and commit reads', async () => {
  const f = await recoveryFlowFixture()
  f.losePublishReply()
  await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Lost publish reply')
  const saved = f.published[0]?.attempt.delegated
  const originalAcceptedPosition = (
    await f.store.getChain({ chainID: f.identity.chainID, nodes: [f.node(1)] })
  )?.nodes?.[0]?.head
  f.expire()
  const reopened = f.reopen()
  const calls: Array<string> = []
  const publish = reopened.params.publish
  reopened.params.publish = async (record) => {
    calls.push('publish')
    return publish(record)
  }
  const info = f.chain.info.bind(f.chain)
  vi.spyOn(f.chain, 'info').mockImplementation(async (query) => {
    calls.push('info')
    return info(query)
  })
  const fetch = f.adapter.fetchTopic.bind(f.adapter)
  vi.spyOn(f.adapter, 'fetchTopic').mockImplementation(async (query) => {
    calls.push('fetch')
    return fetch(query)
  })
  expect(await reopened.flow.resume()).toBe(false)
  expect(calls[0]).toBe('publish')
  expect(calls).not.toContain('fetch')
  const replayed = f.published[1]?.attempt.delegated
  expect(replayed?.rotation).toEqual(saved?.rotation)
  expect(replayed?.delegation).toEqual(saved?.delegation)
  expect(f.journal.record()?.position).toBe(originalAcceptedPosition)
  expect(f.journal.record()?.abandoned).toBe(true)
  expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
})

test.each([false, true])(
  'private recovery retains owed intent after uncertain abandonment: landed=%s',
  async (landed) => {
    const f = await recoveryFlowFixture()
    f.hooks.adopt = async () => {
      throw new Error('Child not persisted')
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Child not persisted')
    const savedIntent = f.journal.intent()
    const reopened = f.reopen()
    f.journal.crashAt({ method: 'markAbandoned', applied: landed })
    await expect(reopened.flow.resume()).rejects.toThrow('crashed')
    expect(f.freshRequests).toEqual([])
    expect(f.journal.record()?.abandoned).toBe(landed)
    const owedIntent = decodeOwedIntent(f.journal.intent() ?? new Uint8Array())
    expect(owedIntent.inFlight).toEqual(
      decodeOwedIntent(savedIntent ?? new Uint8Array()).awaitingBootstrap?.entries,
    )
    f.journal.revive()
    await f.reopen().flow.resume()
    expect(f.journal.record()?.abandoned).toBe(true)
    expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
  },
)

test.each([false, true])(
  'live confirmed recovery retries adoption without repeating confirmation: landed=%s',
  async (landed) => {
    const f = await recoveryFlowFixture()
    const adopt = f.params.adopt
    let first = true
    f.params.adopt = async (params) => {
      if (first) {
        first = false
        if (landed) await adopt(params)
        throw new Error('Uncertain adoption')
      }
      await adopt(params)
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow('Uncertain adoption')
    expect(f.order).not.toContain('prove')
    expect(await f.flow.resume()).toBe(true)
    expect(f.order.filter((value) => value === 'confirm')).toHaveLength(1)
    expect(f.savedProof()?.nodeID).toBe(f.node(1))
    expect(f.journal.record()).toBeNull()
  },
)
