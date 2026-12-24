import type { HubPublishParams } from '@kumiai/hub-tunnel'
import {
  controlRecoveryClock,
  drainUntil,
  FakeHub,
  type MemoryRecoveryJournal,
} from '@kumiai/rpc-testing'
import { toB64U } from '@sozai/codec'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { decodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent, StrandObservation } from '../src/peer.js'
import { recoveryAdoptionFingerprint } from '../src/recovery-journal.js'
import { decodeOwedIntent } from '../src/recovery-record.js'
import { commitTopic } from '../src/topic.js'
import { recoveryFlowFixture } from './fixtures/anchored-recovery-flow.js'
import { publishCommit } from './fixtures/commits.js'
import { chainInfo, delegatedPeers } from './fixtures/delegated-recovery.js'
import { memoryEntryID } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'
import { readOwedIntent, readRecoveryRecord } from './fixtures/recovery-record.js'
import {
  members,
  prepareUnconfirmedRecovery,
  recovery,
  type UnconfirmedRecoveryStart,
} from './fixtures/unconfirmed-recovery.js'

type CrashScenario = Pick<
  UnconfirmedRecoveryStart,
  'hub' | 'recoverySecret' | 'topicID' | 'alice' | 'bob' | 'peers'
> & {
  publications: () => Array<HubPublishParams>
}

type ExpectSettledParams = {
  s: CrashScenario
  alice: TestPeer
  strands: Array<StrandObservation>
  count: number
}

function recordPublications(hub: FakeHub, dropConfirmations = false) {
  let suppressConfirmations = dropConfirmations
  const publications: Array<HubPublishParams> = []
  const publish = hub.publish.bind(hub)
  const publication = vi.spyOn(hub, 'publish').mockImplementation((params) => {
    if (params.senderDID === 'alice' && params.retain === 'log') publications.push(params)
    if (
      suppressConfirmations &&
      params.senderDID === 'alice' &&
      decodeHandshakeFrame(params.payload).kind === HANDSHAKE_KIND.recoveryConfirmRequest
    ) {
      return publish({ ...params, topicID: `undelivered/${params.topicID}` })
    }
    return publish(params)
  })
  onTestFinished(() => publication.mockRestore())
  return {
    publications: () => publications,
    restoreConfirmations: () => {
      suppressConfirmations = false
    },
  }
}

async function prepareOpening(unconfirmed = false) {
  const s = await prepareUnconfirmedRecovery()
  s.restorePublish()
  const { publications, restoreConfirmations } = recordPublications(s.hub, unconfirmed)
  if (unconfirmed) {
    const attempt = s.alice.peer.recover()
    await drainUntil({
      done: () =>
        publications().length === 1 &&
        s.hub.published.some(
          (frame) => frame.senderDID === 'alice' && frame.topicID.startsWith('undelivered/'),
        ),
      description: 'recovery awaiting confirmation',
    })
    await s.bob.peer.resync()
    await vi.advanceTimersByTimeAsync(600)
    expect(await attempt).toEqual({ advanced: false, reenact: [] })
    restoreConfirmations()
  }
  return { ...s, publications }
}

function journalOf(member: TestPeer): MemoryRecoveryJournal {
  if (member.recoveryJournal == null) throw new Error('Missing recovery journal')
  return member.recoveryJournal
}

async function observeCrash(journal: MemoryRecoveryJournal) {
  await drainUntil({ done: () => journal.crashed(), description: 'journal persistence crash' })
}

type RestartAliceParams = {
  s: CrashScenario
  previous?: TestPeer
  onRecovery?: (event: RecoveryEvent) => void
}

async function restartAlice(s: CrashScenario, previous = s.alice) {
  return await reopenAlice({ s, previous })
}

async function reopenAlice({ s, previous = s.alice, onRecovery }: RestartAliceParams) {
  await previous.peer.dispose()
  journalOf(previous).revive()
  const strands: Array<StrandObservation> = []
  const alice = makeMLSPeer({
    hub: s.hub,
    localDID: 'alice',
    recoverySecret: s.recoverySecret,
    options: {
      restartOf: previous,
      recovery,
      onStrand: (observation) => {
        strands.push(observation)
      },
      ...(onRecovery == null ? {} : { onRecovery }),
    },
  })
  s.peers.push(alice)
  return { alice, strands }
}

function frames(s: CrashScenario) {
  return s.hub.published.filter(
    (frame) => frame.senderDID === 'alice' && frame.topicID === s.topicID,
  )
}

function expectSettled({ s, alice, strands, count }: ExpectSettledParams) {
  const commits = frames(s)
  expect(commits).toHaveLength(count)
  expect(commits.length).toBeLessThanOrEqual(2)
  const publications = s.publications()
  expect(publications).toHaveLength(count)
  expect(publications.every((frame) => frame.publishID != null)).toBe(true)
  expect(new Set(publications.map((frame) => frame.publishID)).size).toBe(commits.length)
  const record = journalOf(alice).record()
  expect(record == null || record.abandoned === true).toBe(true)
  expect(strands.filter((observation) => observation.kind === 'own-unmerged')).toEqual([])
}

async function recoverOnce(alice: TestPeer) {
  let result: { advanced: boolean; reenact: Array<string> } | undefined
  let failure: unknown
  const attempt = alice.peer.recover().then(
    (value) => {
      result = value
    },
    (error: unknown) => {
      failure = error
    },
  )
  await drainUntil({
    done: () => result != null || failure != null,
    description: 'recovery with a live responder completed',
  })
  await attempt
  expect(failure).toBeUndefined()
  expect(result).toEqual({ advanced: true, reenact: [] })
}

async function prepareOwedRecovery() {
  controlRecoveryClock(5)
  const hub = new FakeHub()
  const { publications } = recordPublications(hub)
  hub.acceptAtAnyHead()
  const recoverySecret = new Uint8Array(32).fill(0xe2)
  const topicID = commitTopic(recoverySecret)
  const winner = 'role:carol=admin'
  const owed = 'role:bob=admin'
  const peers: Array<TestPeer> = []
  onTestFinished(async () => {
    await Promise.all(peers.map(({ peer }) => peer.dispose()))
  })
  const { sequenceID: winnerSeq } = await publishCommit({
    hub,
    senderDID: 'xavier',
    recoverySecret,
    epoch: 1,
    entries: [winner],
    expectedHead: null,
  })
  const { sequenceID: loserSeq } = await publishCommit({
    hub,
    senderDID: 'yolanda',
    recoverySecret,
    epoch: 1,
    entries: [owed],
    expectedHead: null,
  })
  hub.hideFrom('bob', loserSeq)
  hub.hideFrom('alice', winnerSeq)
  const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret, options: { members, recovery } })
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret,
    options: { members, recovery },
  })
  peers.push(bob, alice)
  await drainUntil({
    done: () => bob.mls.epoch() === 2 && alice.mls.epoch() === 2,
    description: 'both fork branches applied',
  })
  expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(owed)])
  const trigger = async () => {
    hub.revealTo('alice', winnerSeq)
    await hub.publish({ senderDID: 'zoe', topicID, payload: new Uint8Array([0]) })
  }
  const s: CrashScenario = {
    hub,
    recoverySecret,
    topicID,
    alice,
    bob,
    peers,
    publications,
  }
  return { s, owed, trigger }
}

describe('recovery journal crash boundaries', { concurrent: false }, () => {
  test('a crash before the record write publishes nothing and the restart recovers once', async () => {
    const s = await prepareOpening()
    const journal = journalOf(s.alice)
    journal.crashAt({ method: 'put', applied: false })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await observeCrash(journal)
    expect(frames(s)).toHaveLength(0)
    expect(readRecoveryRecord(journal.record())).toBeNull()
    const { alice, strands } = await restartAlice(s)
    await attempt
    await recoverOnce(alice)
    expectSettled({ s, alice, strands, count: 1 })
  })

  test('a crash between the record write and the publish recovers with the recorded publication', async () => {
    const s = await prepareOpening()
    const journal = journalOf(s.alice)
    journal.crashAt({ method: 'put', applied: true })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await observeCrash(journal)
    expect(frames(s)).toHaveLength(0)
    const record = readRecoveryRecord(journal.record())
    expect(record).not.toBeNull()
    const { alice, strands } = await restartAlice(s)
    await attempt
    await alice.peer.replay()
    expect(s.publications()[0]).toMatchObject({
      publishID: record?.publishID,
      expectedHead: record?.attempt.expectedHead,
    })
    const published = s.publications()[0]
    if (published == null) throw new Error('Missing recorded publication')
    expect(decodeCommitFrame(decodeHandshakeFrame(published.payload).payload).commit).toEqual(
      record?.attempt.commit,
    )
    expect(readRecoveryRecord(journal.record())).toMatchObject({
      publishID: record?.publishID,
      abandoned: true,
    })
    await recoverOnce(alice)
    expectSettled({ s, alice, strands, count: 2 })
  })

  test('a crash after the hub accepts and before the published marker abandons that commit once', async () => {
    const s = await prepareOpening()
    const journal = journalOf(s.alice)
    journal.crashAt({ method: 'markPublished', applied: false })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await observeCrash(journal)
    expect(frames(s)).toHaveLength(1)
    const record = readRecoveryRecord(journal.record())
    expect(record?.fingerprint).toBeNull()
    const { alice, strands } = await restartAlice(s)
    await attempt
    await alice.peer.replay()
    expect(readRecoveryRecord(journal.record())).toMatchObject({
      publishID: record?.publishID,
      abandoned: true,
    })
    await recoverOnce(alice)
    expectSettled({ s, alice, strands, count: 2 })
  })

  test('a crash after adoption and before the intent filter still owes the entries', async () => {
    const { s, owed, trigger } = await prepareOwedRecovery()
    const journal = journalOf(s.alice)
    journal.crashAt({ method: 'putIntent', applied: false, occurrence: 2 })
    await trigger()
    await observeCrash(journal)
    expect(readRecoveryRecord(journal.record())).toBeNull()
    expect(s.alice.mls.epoch()).toBe(3)
    expect(readOwedIntent(journal.intent())?.awaitingBootstrap?.entries).toContain(owed)
    const { alice, strands } = await restartAlice(s)
    expect((await alice.peer.replay()).reenact).toEqual([owed])
    expect((await alice.peer.replay()).reenact ?? []).toEqual([])
    expectSettled({ s, alice, strands, count: 1 })
  })

  test.each(['renewal-required', 'refused'] as const)(
    'a bootstrap left open by a recovery that ends as %s finishes without another call',
    async (reason) => {
      const { s, owed, trigger } = await prepareOwedRecovery()
      const journal = journalOf(s.alice)
      journal.crashAt({ method: 'clear', applied: false })
      await trigger()
      await observeCrash(journal)
      const attemptID = readOwedIntent(journal.intent())?.awaitingBootstrap?.attemptID
      expect(attemptID).toEqual(expect.any(String))
      const fetchTopic = s.hub.fetchTopic.bind(s.hub)
      let hasRefusal = false
      let failuresLeft = Number.POSITIVE_INFINITY
      vi.spyOn(s.hub, 'fetchTopic').mockImplementation(async (params) => {
        if (failuresLeft > 0 && params.topicID === s.topicID && params.limit === 1) {
          failuresLeft--
          throw new Error('Transient read failure')
        }
        return await fetchTopic(params)
      })
      const events: Array<RecoveryEvent> = []
      const { alice } = await reopenAlice({ s, onRecovery: (event) => void events.push(event) })
      await alice.peer.replay()
      expect(events).toEqual([])
      if (reason === 'renewal-required')
        vi.spyOn(alice.mls, 'prepareRecovery').mockResolvedValue('renewal-required')
      else {
        const open = alice.mls.openRecoveryVerdict.bind(alice.mls)
        vi.spyOn(alice.mls, 'openRecoveryVerdict').mockImplementation(async (params) => {
          const opened = await open(params)
          hasRefusal ||= opened?.verdict.verdict === 'refused'
          return opened
        })
        const seal = s.bob.mls.sealRecoveryVerdict.bind(s.bob.mls)
        vi.spyOn(s.bob.mls, 'sealRecoveryVerdict').mockImplementation(
          async ({ verdict, ...params }) => {
            const { groupID, requestID, position, commitDigest } = verdict
            return await seal({
              ...params,
              verdict: {
                groupID,
                requestID,
                position,
                commitDigest,
                verdict: 'refused',
                reason: 'policy',
              },
            })
          },
        )
      }
      failuresLeft = 1
      const recovery = alice.peer.recover()
      await drainUntil({
        done: async () => {
          if (events.some(({ phase }) => phase === 'failed')) return true
          if (hasRefusal) await vi.advanceTimersByTimeAsync(10)
          return false
        },
        description: 'the end of the recovery',
      })
      expect(await recovery).toMatchObject({ advanced: false })
      expect(events).toEqual([
        expect.objectContaining({ phase: 'started' }),
        expect.objectContaining({ phase: 'failed', reason }),
      ])
      await vi.advanceTimersByTimeAsync(120_000)
      expect(events.slice(2)).toEqual([
        expect.objectContaining({ phase: 'bootstrapped', attemptID }),
      ])
      expect(readOwedIntent(journal.intent())).toEqual({ owed: [owed], awaitingBootstrap: null })
    },
  )

  test('a crash after adoption and before the record clear finishes as adopted', async () => {
    const { s, owed, trigger } = await prepareOwedRecovery()
    const journal = journalOf(s.alice)
    journal.crashAt({ method: 'clear', applied: false })
    await trigger()
    await observeCrash(journal)
    const record = readRecoveryRecord(journal.record())
    expect(record?.fingerprint).toEqual(expect.any(Uint8Array))
    expect(s.alice.mls.epoch()).toBe(record?.attempt.epoch)
    const { alice, strands } = await restartAlice(s)
    expect((await alice.peer.replay()).reenact).toEqual([owed])
    expect(readRecoveryRecord(journal.record())).toBeNull()
    expect(alice.mls.epoch()).toBe(record?.attempt.epoch)
    expect((await alice.peer.replay()).reenact ?? []).toEqual([])
    expectSettled({ s, alice, strands, count: 1 })
  })

  test.each([false, true])(
    'owed bootstrap entries survive an unresolved successor lookup: transient=%s',
    async (transient) => {
      const { s, owed, trigger } = await prepareOwedRecovery()
      const journal = journalOf(s.alice)
      journal.crashAt({ method: 'clear', applied: false })
      await trigger()
      await observeCrash(journal)
      await s.alice.peer.dispose()
      journal.revive()
      const fetch = s.hub.fetchTopic.bind(s.hub)
      let failed = false
      vi.spyOn(s.hub, 'fetchTopic').mockImplementation((params) => {
        if (transient && !failed && params.topicID === s.topicID && params.limit === 1) {
          failed = true
          return Promise.reject(new Error('Transient read failure'))
        }
        return fetch(params)
      })
      const events: Array<RecoveryEvent> = []
      const alice = makeMLSPeer({
        hub: s.hub,
        localDID: 'alice',
        recoverySecret: s.recoverySecret,
        options: {
          restartOf: s.alice,
          recovery,
          onRecovery: (event) => {
            events.push(event)
          },
        },
      })
      s.peers.push(alice)
      const reenact = [
        ...((await alice.peer.replay()).reenact ?? []),
        ...((await alice.peer.replay()).reenact ?? []),
      ]
      await alice.peer.resync()
      expect(failed).toBe(transient)
      expect(reenact).toEqual([owed])
      expect(events.filter((event) => event.phase === 'bootstrapped')).toHaveLength(1)
      expect(readOwedIntent(journal.intent())).toEqual({ owed: [owed], awaitingBootstrap: null })
      expect(readRecoveryRecord(journal.record())).toBeNull()
      expect((await alice.peer.replay()).reenact ?? []).toEqual([])
    },
  )

  test('a crash before the abandon marker keeps the record open until another restart settles it', async () => {
    const s = await prepareOpening(true)
    const journal = journalOf(s.alice)
    const record = readRecoveryRecord(journal.record())
    expect(record).not.toBeNull()
    journal.crashAt({ method: 'markAbandoned', applied: false })
    const first = await restartAlice(s)
    await observeCrash(journal)
    expect(readRecoveryRecord(journal.record())).toEqual(record)
    expect(readRecoveryRecord(journal.record())?.abandoned).toBe(false)
    expect(await journal.abandoned()).toEqual([])
    expect(frames(s)).toHaveLength(1)
    await expect(first.alice.peer.recover()).rejects.toThrow('Recovery journal crashed')
    expect(frames(s)).toHaveLength(1)
    const second = await restartAlice(s, first.alice)
    await second.alice.peer.replay()
    expect(readRecoveryRecord(journal.record())).toMatchObject({ abandoned: true })
    await recoverOnce(second.alice)
    expectSettled({
      s,
      alice: second.alice,
      strands: [...first.strands, ...second.strands],
      count: 2,
    })
  })

  test('a crash before forgetting abandoned identities keeps them for retry after the cursor is saved', async () => {
    const s = await prepareOpening(true)
    const journal = journalOf(s.alice)
    const record = readRecoveryRecord(journal.record())
    journal.crashAt({ method: 'forgetAbandonedBefore', applied: false })
    const first = await restartAlice(s)
    await observeCrash(journal)
    const identities = await journal.abandoned()
    expect(identities).toEqual([{ position: frames(s)[0]?.sequenceID, identity: record?.identity }])
    expect(frames(s)).toHaveLength(2)
    const cursor = await first.alice.appOutbox.getCommitCursor()
    expect(cursor?.position).toBe(frames(s)[1]?.sequenceID)
    expect(cursor?.stranded).not.toBe(true)
    const second = await restartAlice(s, first.alice)
    await second.alice.peer.replay()
    expect(await journal.abandoned()).toEqual([])
    expectSettled({
      s,
      alice: second.alice,
      strands: [...first.strands, ...second.strands],
      count: 2,
    })
  })
})

describe('delegated recovery crash boundaries', { concurrent: false }, () => {
  test.each(['put', 'markPublished', 'adoption'] as const)(
    'restart resolves one accepted child after a crash at %s',
    async (boundary) => {
      const s = await delegatedPeers()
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
      if (boundary === 'put') s.alice.recoveryJournal.crashAt({ method: 'put', applied: true })
      else
        s.alice.recoveryJournal.crashAt({
          method: 'markPublished',
          applied: boundary === 'adoption',
        })
      if (boundary !== 'put') s.publications.push('001')
      await expect(s.finish()).rejects.toThrow('crashed')
      const stored = s.alice.recoveryJournal.record()
      if (stored == null) throw new Error('Missing durable record')
      if (boundary !== 'adoption') s.publications.push('001')
      await s.restart()
      await s.alice.peer.replay()
      expect(s.accepted).toEqual(new Map([[stored.publishID, '001']]))
      expect(s.alice.recoveryJournal.record()).toMatchObject({ position: '001', abandoned: true })
      expect(s.published).toHaveLength(boundary === 'markPublished' ? 2 : 1)
    },
  )
})

const recoveryFlowBoundaries = [
  'journal.put',
  'publish',
  'markPublished',
  'intent',
  'durableAdopt',
  'prove',
  'slot.save',
  'prepare',
  'rearmCommit',
  'lifecycleCheck',
  'build',
  'recovery.clear',
] as const

test.each(
  recoveryFlowBoundaries.flatMap((boundary) =>
    [false, true].map((landed) => ({ boundary, landed })),
  ),
)(
  'recovery crash boundaries preserve exact replay and owed intent: $boundary landed=$landed',
  async ({ boundary, landed }) => {
    const f = await recoveryFlowFixture()
    const failure = new Error(`Lost ${boundary} acknowledgement`)
    if (
      boundary === 'journal.put' ||
      boundary === 'markPublished' ||
      boundary === 'intent' ||
      boundary === 'recovery.clear'
    ) {
      const method =
        boundary === 'journal.put'
          ? 'put'
          : boundary === 'intent'
            ? 'putIntent'
            : boundary === 'recovery.clear'
              ? 'clear'
              : 'markPublished'
      f.journal.crashAt({ method, applied: landed })
    } else if (boundary === 'publish') {
      if (landed) f.losePublishReply()
      else
        f.params.publish = async () => {
          throw failure
        }
    } else if (boundary === 'durableAdopt') {
      const adopt = f.params.adopt
      f.params.adopt = async (params) => {
        if (landed) await adopt(params)
        throw failure
      }
    } else if (boundary === 'slot.save') {
      const save = f.save.getMockImplementation()
      f.save.mockImplementationOnce(async (slot) => {
        if (landed) await save?.(slot)
        throw failure
      })
    } else if (boundary === 'prove') {
      const prove = vi.mocked(f.chain.prove).getMockImplementation()
      vi.mocked(f.chain.prove).mockImplementationOnce(async (params) => {
        if (landed) await prove?.(params)
        throw failure
      })
    } else if (boundary === 'rearmCommit') {
      const rearm = vi.mocked(f.params.mux.rearmTopic).getMockImplementation()
      vi.mocked(f.params.mux.rearmTopic).mockImplementationOnce((topic) => {
        if (landed) rearm?.(topic)
        throw failure
      })
    } else {
      const method =
        boundary === 'lifecycleCheck'
          ? 'checkLifecycle'
          : boundary === 'build'
            ? 'buildRuntime'
            : 'prepare'
      const perform = f.params[method]
      f.params[method] = async () => {
        if (landed) await perform()
        throw failure
      }
    }
    await expect(f.flow.attempt(f.candidate)).rejects.toThrow()
    await f.flow.drained()
    if (boundary === 'prepare') {
      expect(f.effects.prepared).toBe(landed)
      expect(await f.store.getTopicBinding({ topicID: f.preparationTopicID })).toEqual(
        landed ? { chainID: f.identity.chainID, kind: 'member' } : null,
      )
    }
    if (boundary === 'lifecycleCheck')
      expect(f.effects.lifecycleNode).toBe(landed ? f.node(1) : null)
    if (boundary === 'build') expect(f.runtime.hasInboxLane()).toBe(landed)
    const stored = f.journal.record()
    const savedIntent = f.journal.intent()
    f.hooks.prepare = async () => {}
    f.hooks.lifecycle = async () => {}
    f.hooks.build = async () => {}
    const fresh = f.reopen()
    const position = (await f.store.getChain({ chainID: f.identity.chainID, nodes: [f.node(1)] }))
      ?.nodes?.[0]?.head
    let installed = false
    if (position != null) {
      const tuple = { position, commitDigest: toB64U(f.candidate.record.identity) }
      const expected = await f.candidate.pending.confirmationKey(tuple)
      const applied = await fresh.mls.confirmationKey(tuple)
      installed =
        applied.epoch === f.candidate.pending.epoch &&
        toB64U(recoveryAdoptionFingerprint(applied.key)) ===
          toB64U(recoveryAdoptionFingerprint(expected))
      expected.fill(0)
      applied.key.fill(0)
    }
    const resumed = await fresh.flow.resume()
    if (installed && !(boundary === 'recovery.clear' && landed)) {
      expect(resumed).toBe(true)
      expect(f.savedProof()?.nodeID).toBe(f.candidate.record.attempt.delegated?.child)
      expect(f.journal.record()).toBeNull()
      expect(f.journal.intent()).toEqual(savedIntent)
    } else if (stored != null) {
      expect(resumed).toBe(false)
      expect(f.journal.record()?.abandoned).toBe(true)
      expect(f.freshRequests).toHaveLength(1)
    } else {
      expect(resumed).toBe(false)
      expect(f.journal.record()).toBeNull()
    }
    if ((boundary === 'publish' && landed) || boundary === 'markPublished') {
      const saved = f.published[0]?.attempt.delegated
      const replayed = f.published.at(-1)?.attempt.delegated
      expect(replayed?.rotation).toEqual(saved?.rotation)
      expect(replayed?.delegation).toEqual(saved?.delegation)
      const originalAcceptedPosition = (
        await f.store.getChain({ chainID: f.identity.chainID, nodes: [f.node(1)] })
      )?.nodes?.[0]?.head
      expect(f.journal.record()?.position).toBe(originalAcceptedPosition)
    }
    expect(f.publicByteCandidateBuilds).not.toHaveBeenCalled()
    expect(decodeOwedIntent(f.journal.intent() ?? new Uint8Array()).owed).toEqual(['already-owed'])
  },
)
