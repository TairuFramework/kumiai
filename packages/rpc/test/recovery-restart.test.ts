import { createMemoryRecoveryJournal, drainUntil } from '@kumiai/rpc-testing'
import { toUTF } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import { encodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent, StrandObservation } from '../src/peer.js'
import {
  decodeRecoveryConfirmRequest,
  decodeRecoveryVerdict,
  encodeRecoveryConfirmRequest,
  encodeRecoveryVerdict,
} from '../src/recovery.js'
import {
  encodeRecoveryAttempt,
  type OpenRecoveryRecord,
  openRecoveryRecord,
  recoveryIdentity,
} from '../src/recovery-record.js'
import { rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryGroupMLS, sealMemoryRecoveryVerdict } from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'
import { readOwedIntent, readRecoveryRecord } from './fixtures/recovery-record.js'
import {
  prepareUnconfirmedRecovery,
  recovery,
  startUnconfirmedRecovery,
  type UnconfirmedRecoveryStart,
} from './fixtures/unconfirmed-recovery.js'

const frames = (s: UnconfirmedRecoveryStart) =>
  s.hub.published.filter((frame) => frame.topicID === s.topicID && frame.senderDID === 'alice')

async function restartAlice(s: UnconfirmedRecoveryStart, options: MakeMLSPeerOptions = {}) {
  await s.alice.peer.dispose()
  const strands: Array<StrandObservation> = []
  const events: Array<RecoveryEvent> = []
  const restartedAlice = makeMLSPeer({
    hub: s.hub,
    localDID: 'alice',
    recoverySecret: s.recoverySecret,
    options: {
      restartOf: s.alice,
      recovery,
      onStrand: (value) => {
        strands.push(value)
      },
      onRecovery: (value) => {
        events.push(value)
      },
      ...options,
    },
  })
  s.peers.push(restartedAlice)
  return { restartedAlice, strands, events }
}

async function finishAttempt(member: TestPeer, s: UnconfirmedRecoveryStart) {
  const confirmations = s.confirmations()
  const published = s.hub.published.length
  let settled = false
  const attempt = member.peer.recover().then(
    (value) => {
      settled = true
      return { value }
    },
    (error: unknown) => {
      settled = true
      return { error }
    },
  )
  for (let round = 0; round < 10 && !settled; round += 1) {
    await drainUntil({
      done: () =>
        settled ||
        s.confirmations() > confirmations ||
        s.hub.published
          .slice(published)
          .some(
            (frame) =>
              frame.senderDID === 'bob' &&
              decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
          ),
      description: 'recovery attempt settled, verdict delivered or confirmation dropped',
    })
    await vi.advanceTimersByTimeAsync(200)
  }
  expect(settled).toBe(true)
  return attempt
}

async function crashAfterAdoption() {
  const s = await prepareUnconfirmedRecovery()
  s.restorePublish()
  s.alice.recoveryJournal?.crashAt({ method: 'clear', applied: false })
  const attempt = s.alice.peer.recover().catch(() => undefined)
  await drainUntil({
    done: () => s.alice.recoveryJournal?.crashed() === true,
    description: 'adopted recovery before clear',
  })
  await s.alice.peer.dispose()
  await attempt
  const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
  if (record == null) throw new Error('Missing adopted record')
  s.alice.recoveryJournal?.revive()
  return { s, record }
}

async function seedRecord({
  head = false,
  landed = true,
  foreign = false,
  ahead = false,
}: {
  head?: boolean
  landed?: boolean
  foreign?: boolean
  ahead?: boolean
} = {}) {
  const s = await prepareUnconfirmedRecovery()
  s.restorePublish()
  await s.alice.peer.dispose()
  await s.bob.peer.dispose()
  const requestID = crypto.randomUUID()
  const request = await s.alice.mls.createRecoveryRequest({
    purpose: 'rejoin',
    requestID,
    deadlineMs: 600,
  })
  const sealed = await s.bob.mls.sealGroupInfo(request)
  const pending = await s.alice.mls.applyRecovery({ sealed, requestID })
  if (pending == null || 'renewalRequired' in pending) throw new Error('Missing recovery candidate')
  let expectedHead: string | null = null
  if (head || ahead) {
    expectedHead = (
      await publishCommit({
        hub: s.hub,
        senderDID: 'bob',
        recoverySecret: s.recoverySecret,
        epoch: ahead ? 5 : 1,
      })
    ).sequenceID
  }
  const record: OpenRecoveryRecord = openRecoveryRecord({
    publishID: crypto.randomUUID(),
    identity: recoveryIdentity(pending.commit),
    position: null,
    fingerprint: null,
    abandoned: false,
    content: encodeRecoveryAttempt({
      expectedHead,
      commit: pending.commit,
      epoch: pending.epoch,
      requestID,
      request,
      freshIn: null,
      delegated: null,
    }),
  })
  if (foreign) {
    await publishCommit({
      hub: s.hub,
      senderDID: 'bob',
      recoverySecret: s.recoverySecret,
      epoch: 1,
    })
  } else if (landed) {
    await s.hub.publish({
      senderDID: 'alice',
      topicID: s.topicID,
      retain: 'log',
      publishID: record.publishID,
      expectedHead,
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({
          commit: record.attempt.commit,
          sealedEntries: new Uint8Array(),
        }),
      }),
    })
  }
  const journal = createMemoryRecoveryJournal({ record })
  return { s, record, journal }
}

function injectVerdict(s: UnconfirmedRecoveryStart, verdict: 'superseded' | 'refused') {
  s.restorePublish()
  const publish = s.hub.publish.bind(s.hub)
  vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
    if (params.senderDID === 'alice' && params.topicID === rendezvousTopic(s.recoverySecret)) {
      const frame = decodeHandshakeFrame(params.payload)
      if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
        const request = decodeRecoveryConfirmRequest(frame.payload)
        const sealed = await sealMemoryRecoveryVerdict({
          request: request.request,
          signer: 'bob',
          verdict: {
            groupID: JSON.parse(toUTF(request.request)).groupID,
            requestID: request.requestID,
            position: request.position,
            commitDigest: request.commitDigest,
            verdict,
            reason: 'policy',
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
    return publish(params)
  })
}

describe('recovery restart reconciliation', { concurrent: false }, () => {
  test('a transient successor read failure leaves the open commit unstranded', async () => {
    const s = await startUnconfirmedRecovery()
    await s.bob.peer.dispose()
    const fetch = s.hub.fetchTopic.bind(s.hub)
    let failed = false
    vi.spyOn(s.hub, 'fetchTopic').mockImplementation((params) => {
      if (!failed && params.topicID === s.topicID && params.limit === 1) {
        failed = true
        return Promise.reject(new Error('Transient read failure'))
      }
      return fetch(params)
    })
    const { restartedAlice, strands } = await restartAlice(s)
    await restartedAlice.peer.replay()
    await restartedAlice.peer.resync()
    expect(failed).toBe(true)
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    expect((await restartedAlice.appOutbox.getCommitCursor())?.stranded).not.toBe(true)
  })

  test('an accepted publish with a lost response leaves the open commit unstranded', async () => {
    const strands: Array<StrandObservation> = []
    const s = await prepareUnconfirmedRecovery({
      onStrand: (value) => {
        strands.push(value)
      },
    })
    s.restorePublish()
    const publish = s.hub.publish.bind(s.hub)
    let failed = false
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      const result = await publish(params)
      if (!failed && params.senderDID === 'alice' && params.topicID === s.topicID) {
        failed = true
        throw new Error('Publish response lost')
      }
      return result
    })
    await expect(s.alice.peer.recover()).rejects.toThrow('Publish response lost')
    expect(failed).toBe(true)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.position).toBeNull()
    await finishAttempt(s.alice, s)
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    expect((await s.alice.appOutbox.getCommitCursor())?.stranded).not.toBe(true)
  })

  test('a restart that already adopted its recovery commit finishes bookkeeping and clears the record', async () => {
    const { s, record } = await crashAfterAdoption()
    const before = frames(s).length
    const { restartedAlice, strands } = await restartAlice(s)
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toBeNull()
    expect(restartedAlice.mls.epoch()).toBe(record.attempt.epoch)
    expect(frames(s)).toHaveLength(before)
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    await s.bob.peer.commit({
      build: buildLedgerCommit({ member: s.bob, tokens: ['role:carol=member'] }),
    })
    await restartedAlice.peer.resync()
    expect(restartedAlice.mls.epoch()).toBe(record.attempt.epoch + 1)
  })

  test.each([false, true])(
    'an adopted bootstrap survives an unresolved successor lookup: transient=%s',
    async (transient) => {
      const { s, record } = await crashAfterAdoption()
      const fetch = s.hub.fetchTopic.bind(s.hub)
      let failed = false
      vi.spyOn(s.hub, 'fetchTopic').mockImplementation((params) => {
        if (transient && !failed && params.topicID === s.topicID && params.limit === 1) {
          failed = true
          return Promise.reject(new Error('Transient read failure'))
        }
        return fetch(params)
      })
      const { restartedAlice, events } = await restartAlice(s)
      await restartedAlice.peer.replay()
      await restartedAlice.peer.replay()
      await restartedAlice.peer.resync()
      expect(failed).toBe(transient)
      expect(restartedAlice.mls.epoch()).toBe(record.attempt.epoch)
      expect(events.filter((event) => event.phase === 'bootstrapped')).toHaveLength(1)
      expect(readOwedIntent(s.alice.recoveryJournal?.intent())).toBeNull()
      const journal = s.alice.recoveryJournal
      if (journal == null) throw new Error('Missing recovery journal')
      const writes = vi.spyOn(journal, 'putIntent')
      await restartedAlice.peer.replay()
      await restartedAlice.peer.replay()
      expect(writes).not.toHaveBeenCalled()
    },
  )

  test('restart adoption clears a stranded cursor before a second restart', async () => {
    const { s, record } = await crashAfterAdoption()
    await s.alice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: null,
      epoch: record.attempt.epoch,
      stranded: true,
    })
    const { restartedAlice, strands } = await restartAlice(s)
    await restartedAlice.peer.replay()
    expect(await restartedAlice.appOutbox.getCommitCursor()).toEqual({
      source: 'loopback:test',
      position: record.position,
      epoch: record.attempt.epoch,
    })
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    const before = frames(s).length
    const second = await restartAlice({ ...s, alice: restartedAlice })
    await second.restartedAlice.peer.replay()
    await second.restartedAlice.peer.resync()
    expect(frames(s)).toHaveLength(before)
    expect(second.events.filter((value) => value.phase === 'started')).toEqual([])
    expect(second.strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
  })

  test('a restart does not bootstrap a heal whose intent preceded adoption', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    const journal = s.alice.recoveryJournal
    if (journal == null) throw new Error('Missing journal')
    journal.crashAt({ method: 'putIntent', applied: true })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await drainUntil({
      done: () => journal.crashed(),
      description: 'intent persisted before adoption',
    })
    await s.alice.peer.dispose()
    await attempt
    journal.revive()
    expect(s.alice.mls.epoch()).toBe(1)
    const { restartedAlice, events } = await restartAlice(s)
    await restartedAlice.peer.replay()
    expect(events.filter((value) => value.phase === 'bootstrapped')).toEqual([])
    expect(restartedAlice.mls.epoch()).toBe(1)
    expect(readOwedIntent(journal.intent())?.awaitingBootstrap).toBeNull()
  })

  test.each([false, true])(
    'an abandoned own commit ahead of the local epoch emits no strand observation: stranded=%s',
    async (strandedCursor) => {
      const s = await prepareUnconfirmedRecovery()
      s.restorePublish()
      await s.alice.peer.dispose()
      await s.bob.peer.dispose()
      s.bob.mls.adopt(s.bob.mls.buildCommit([]))
      const requestID = crypto.randomUUID()
      const request = await s.alice.mls.createRecoveryRequest({
        purpose: 'rejoin',
        requestID,
        deadlineMs: 600,
      })
      const sealed = await s.bob.mls.sealGroupInfo(request)
      const pending = await s.alice.mls.applyRecovery({ sealed, requestID })
      if (pending == null || 'renewalRequired' in pending) throw new Error('Missing candidate')
      const record: OpenRecoveryRecord = openRecoveryRecord({
        publishID: crypto.randomUUID(),
        identity: recoveryIdentity(pending.commit),
        position: null,
        fingerprint: null,
        abandoned: false,
        content: encodeRecoveryAttempt({
          expectedHead: null,
          commit: pending.commit,
          epoch: pending.epoch,
          requestID,
          request,
          freshIn: null,
          delegated: null,
        }),
      })
      const published = await s.hub.publish({
        senderDID: 'alice',
        topicID: s.topicID,
        retain: 'log',
        publishID: record.publishID,
        expectedHead: null,
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({
            commit: record.attempt.commit,
            sealedEntries: new Uint8Array(),
          }),
        }),
      })
      const journal = createMemoryRecoveryJournal({ record })
      await journal.markAbandoned({ publishID: record.publishID, position: published.sequenceID })
      if (strandedCursor) {
        await s.alice.appOutbox.putCommitCursor({
          source: 'loopback:test',
          position: null,
          epoch: 1,
          stranded: true,
        })
      }
      expect((await s.alice.mls.readCommitHeader(record.attempt.commit))?.epoch).toBeGreaterThan(
        s.alice.mls.epoch(),
      )
      const { restartedAlice, strands } = await restartAlice(s, { recoveryJournal: journal })
      await restartedAlice.peer.replay()
      await restartedAlice.peer.resync()
      expect(strands).toEqual([])
      expect(await restartedAlice.appOutbox.getCommitCursor()).toMatchObject({ stranded: true })
    },
  )

  test('an abandoned identity at a historical epoch does not strand a reset cursor', async () => {
    const { s, journal, record } = await seedRecord()
    const position = frames(s)[0]?.sequenceID
    if (position == null) throw new Error('Missing abandoned position')
    await journal.markAbandoned({ publishID: record.publishID, position })
    await s.alice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: null,
      epoch: 2,
    })
    s.alice.mls.adopt(s.alice.mls.buildCommit([]))
    const { restartedAlice, events, strands } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(await restartedAlice.appOutbox.getCommitCursor()).toEqual({
      source: 'loopback:test',
      position,
      epoch: 2,
    })
    expect(events.filter((value) => value.phase === 'started')).toEqual([])
    expect(strands).toEqual([])
  })

  test('an empty journal adds no intent or pruning writes to replay and commit', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    await s.alice.peer.replay()
    const journal = s.alice.recoveryJournal
    if (journal == null) throw new Error('Missing journal')
    const clear = vi.spyOn(journal, 'clearIntent')
    const prune = vi.spyOn(journal, 'forgetAbandonedBefore')
    await s.alice.peer.replay()
    await s.alice.peer.commit({ build: buildLedgerCommit({ member: s.alice, tokens: [] }) })
    expect(clear).not.toHaveBeenCalled()
    expect(prune).not.toHaveBeenCalled()
  })

  test.each(['advance', 'walk'] as const)(
    'failed pruning preserves an applied %s and retries later',
    async (operation) => {
      const { s, journal, record } = await seedRecord({ landed: false })
      const identity = { position: '000000000000', identity: record.identity }
      await journal.markAbandoned({ publishID: record.publishID, position: identity.position })
      await journal.clear(record.publishID)
      const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
      await restartedAlice.peer.replay()
      const prune = vi.spyOn(journal, 'forgetAbandonedBefore')
      journal.failNext('forgetAbandonedBefore')
      let position: string | undefined
      if (operation === 'advance') {
        const result = await restartedAlice.peer.commit({
          build: buildLedgerCommit({ member: restartedAlice, tokens: [] }),
        })
        expect(result).toEqual({})
        expect(restartedAlice.mls.epoch()).toBe(2)
        position = s.hub.published.findLast((frame) => frame.topicID === s.topicID)?.sequenceID
      } else {
        const published = await s.hub.publish({
          senderDID: 'bob',
          topicID: s.topicID,
          retain: 'log',
          payload: new Uint8Array([0]),
        })
        position = published.sequenceID
        await drainUntil({
          done: async () =>
            (await restartedAlice.appOutbox.getCommitCursor())?.position === position,
          description: 'walk cursor persisted',
        })
      }
      expect(prune).toHaveBeenCalledTimes(1)
      await expect(prune.mock.results[0]?.value).rejects.toThrow('Recovery journal write refused')
      expect(await restartedAlice.appOutbox.getCommitCursor()).toMatchObject({ position })
      expect(await journal.abandoned()).toEqual([identity])
      await restartedAlice.peer.replay()
      expect(await journal.abandoned()).toEqual([])
      expect(prune).toHaveBeenCalledTimes(2)
    },
  )

  test.each(['get', 'abandoned'] as const)(
    'a failed journal %s read rejects replay and permits retry',
    async (method) => {
      const s = await prepareUnconfirmedRecovery()
      await s.alice.peer.replay()
      s.alice.recoveryJournal?.failNext(method)
      await expect(s.alice.peer.replay()).rejects.toThrow('Recovery journal write refused')
      await expect(s.alice.peer.replay()).resolves.toEqual({})
    },
  )

  test('an equal-epoch restore on another lineage is not taken as adopted', async () => {
    const { s } = await crashAfterAdoption()
    const { restartedAlice } = await restartAlice(s, {
      mls: createMemoryGroupMLS({
        restore: { ...s.alice.mls.snapshot(), lineage: 'other', recoveryReceipts: [] },
        onAdvance: (e) => s.alice.crypto.setEpoch(e),
      }),
    })
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
    })
  })

  test('another commit at the expected head does not count as a lost race', async () => {
    const { s, journal } = await seedRecord({ head: true })
    const position = frames(s)[0]?.sequenceID
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(journal.record())).toMatchObject({ abandoned: true, position })
  })

  test('a null expected head finds the record at the start of the log', async () => {
    const { s, journal } = await seedRecord()
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(journal.record())).toMatchObject({ abandoned: true })
  })

  test('a different first successor clears the record and recovery runs normally', async () => {
    const { s, journal } = await seedRecord({ foreign: true })
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(journal.record())).toBeNull()
    const restartedBob = makeMLSPeer({
      hub: s.hub,
      localDID: 'bob',
      recoverySecret: s.recoverySecret,
      options: { restartOf: s.bob, recovery },
    })
    s.peers.push(restartedBob)
    await restartedBob.peer.resync()
    await drainUntil({
      done: () => restartedBob.mls.epoch() > 1,
      description: 'responder recovered its seeded commit',
    })
    expect(await finishAttempt(restartedAlice, s)).toHaveProperty('value.advanced', true)
    expect(frames(s)).toHaveLength(1)
  })

  test.each([true, false])(
    'a trimmed slot after the expected head clears the record and recovery runs normally: landed=%s',
    async (landed) => {
      const { s, journal, record } = await seedRecord({ head: true, foreign: !landed })
      const position = s.hub.published
        .filter((frame) => frame.topicID === s.topicID)
        .at(-1)?.sequenceID
      if (position == null) throw new Error('Missing successor position')
      s.hub.trim(s.topicID, `${position}z`)
      const publish = vi.spyOn(s.hub, 'publish')
      const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
      await restartedAlice.peer.replay()
      expect(readRecoveryRecord(journal.record())).toBeNull()
      const restartedBob = makeMLSPeer({
        hub: s.hub,
        localDID: 'bob',
        recoverySecret: s.recoverySecret,
        options: { restartOf: s.bob, recovery },
      })
      s.peers.push(restartedBob)
      await restartedBob.peer.replay()
      expect(await finishAttempt(restartedAlice, s)).toHaveProperty('value.advanced', true)
      expect(readRecoveryRecord(journal.record())).toBeNull()
      expect(
        publish.mock.calls.filter(([params]) => params.publishID === record.publishID),
      ).toEqual([])
    },
  )

  test('an adopted recovery commit that was trimmed finishes bookkeeping and clears the record', async () => {
    const { s, record } = await crashAfterAdoption()
    if (record.position == null) throw new Error('Missing adopted position')
    s.hub.trim(s.topicID, `${record.position}z`)
    await s.alice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: null,
      epoch: record.attempt.epoch,
      stranded: true,
    })
    const { restartedAlice, strands } = await restartAlice(s)
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toBeNull()
    expect(restartedAlice.mls.epoch()).toBe(record.attempt.epoch)
    expect(await restartedAlice.appOutbox.getCommitCursor()).toEqual({
      source: 'loopback:test',
      position: record.position,
      epoch: record.attempt.epoch,
    })
    expect(strands).toEqual([])
    const published = s.hub.published.filter((frame) => frame.topicID === s.topicID).length
    await restartedAlice.peer.resync()
    expect(s.hub.published.filter((frame) => frame.topicID === s.topicID)).toHaveLength(published)
  })

  test('a running recovery that loses its slot to a trimmed commit tries again', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    const publish = s.hub.publish.bind(s.hub)
    const attempts: Array<string | undefined> = []
    vi.spyOn(s.hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && params.topicID === s.topicID) {
        attempts.push(params.publishID)
        if (attempts.length === 1) {
          const { sequenceID } = await publish({
            senderDID: 'bob',
            topicID: s.topicID,
            retain: 'log',
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.commit,
              payload: new Uint8Array([255]),
            }),
          })
          s.hub.trim(s.topicID, `${sequenceID}z`)
        }
      }
      return publish(params)
    })
    expect(await finishAttempt(s.alice, s)).toHaveProperty('value.advanced', true)
    expect(attempts).toHaveLength(2)
    expect(new Set(attempts).size).toBe(2)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toBeNull()
  })

  test('a published but unadopted recovery commit that was trimmed is abandoned', async () => {
    const { s, record } = await crashAfterAdoption()
    if (record.position == null) throw new Error('Missing published position')
    s.hub.trim(s.topicID, `${record.position}z`)
    const { restartedAlice } = await restartAlice(s, {
      mls: createMemoryGroupMLS({
        restore: { ...s.alice.mls.snapshot(), lineage: 'other', recoveryReceipts: [] },
        onAdvance: (e) => s.alice.crypto.setEpoch(e),
      }),
    })
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      position: record.position,
    })
  })

  test('a recorded commit missing from a fully covered log is republished under its own publication', async () => {
    const { s, journal, record } = await seedRecord({ landed: false })
    const publish = vi.spyOn(s.hub, 'publish')
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(frames(s)).toHaveLength(1)
    expect(
      publish.mock.calls.filter(
        ([params]) => params.senderDID === 'alice' && params.topicID === s.topicID,
      ),
    ).toEqual([
      [
        expect.objectContaining({
          publishID: record.publishID,
          expectedHead: record.attempt.expectedHead,
        }),
      ],
    ])
    expect(readRecoveryRecord(journal.record())).toMatchObject({ abandoned: true })
  })

  test('an abandoned record never authorises a second fresh publication', async () => {
    const s = await startUnconfirmedRecovery()
    const { restartedAlice } = await restartAlice(s)
    await restartedAlice.peer.replay()
    await finishAttempt(restartedAlice, s)
    await vi.advanceTimersByTimeAsync(10_000)
    await finishAttempt(restartedAlice, s)
    expect(frames(s)).toHaveLength(2)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      attempt: { freshIn: expect.any(String) },
    })
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())?.abandoned).toBe(false)
  })

  test('a superseded fresh publication after a restart publishes no third commit', async () => {
    const s = await startUnconfirmedRecovery()
    injectVerdict(s, 'superseded')
    const { restartedAlice, events } = await restartAlice(s)
    await restartedAlice.peer.replay()
    await finishAttempt(restartedAlice, s)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      attempt: { freshIn: expect.any(String) },
    })
    await finishAttempt(restartedAlice, s)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(frames(s)).toHaveLength(2)
    expect(events.at(-1)).toMatchObject({ phase: 'failed', reason: 'unconfirmed' })
  })

  test('a refused fresh publication after a restart is not followed by another', async () => {
    const s = await startUnconfirmedRecovery()
    injectVerdict(s, 'refused')
    const { restartedAlice, events } = await restartAlice(s)
    await restartedAlice.peer.replay()
    await finishAttempt(restartedAlice, s)
    expect(events.at(-1)).toMatchObject({ phase: 'failed', reason: 'refused' })
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      attempt: { freshIn: expect.any(String) },
    })
    await finishAttempt(restartedAlice, s)
    expect(frames(s)).toHaveLength(2)
  })

  test('a fresh publication that loses the head race does not rearm the budget', async () => {
    const s = await startUnconfirmedRecovery()
    injectVerdict(s, 'superseded')
    const { restartedAlice } = await restartAlice(s)
    await restartedAlice.peer.replay()
    const journal = restartedAlice.recoveryJournal
    if (journal == null) throw new Error('Missing recovery journal')
    const put = vi.spyOn(journal, 'put')
    const fetch = s.hub.fetchTopic.bind(s.hub)
    let raced = false
    vi.spyOn(s.hub, 'fetchTopic').mockImplementation(async (params) => {
      const result = await fetch(params)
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
          epoch: 2,
          entries: ['race'],
        })
      }
      return result
    })
    await finishAttempt(restartedAlice, s)
    expect(raced).toBe(true)
    expect(put.mock.calls).toHaveLength(2)
    const first = put.mock.calls[0]?.[0]
    const second = put.mock.calls[1]?.[0]
    if (first == null || second == null) throw new Error('Missing journal writes')
    const firstAttempt = openRecoveryRecord({
      ...first,
      position: null,
      fingerprint: null,
      abandoned: false,
    }).attempt
    const secondAttempt = openRecoveryRecord({
      ...second,
      position: null,
      fingerprint: null,
      abandoned: false,
    }).attempt
    expect(firstAttempt.freshIn).toEqual(expect.any(String))
    expect(secondAttempt.freshIn).toBe(firstAttempt.freshIn)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      attempt: { freshIn: expect.any(String) },
    })
    const trace = restartedAlice.recoveryJournal?.trace() ?? []
    const abandoned = trace.findIndex((value) => value.startsWith('markAbandoned:'))
    expect(trace.slice(abandoned + 1).filter((value) => value.startsWith('put:'))).toHaveLength(2)
    await finishAttempt(restartedAlice, s)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(frames(s)).toHaveLength(2)
  })

  test('an unresolved commit before abandoned work remains durable and is revisited after restart', async () => {
    const { s, journal, record } = await seedRecord({ ahead: true })
    const before = await s.alice.appOutbox.getCommitCursor()
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(await restartedAlice.appOutbox.getCommitCursor()).toMatchObject({
      position: before?.position ?? null,
      stranded: true,
    })
    expect(readRecoveryRecord(journal.record())).toMatchObject({ abandoned: true })
    const next = { ...s, alice: restartedAlice }
    {
      const { restartedAlice, strands } = await restartAlice(next)
      await restartedAlice.peer.replay()
      expect(strands).toContainEqual(
        expect.objectContaining({
          kind: 'ahead',
          position: record.attempt.expectedHead,
        }),
      )
      expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    }
  })

  test('successive restarts recognise replaced abandoned work behind an unresolved commit', async () => {
    const { s, journal, record } = await seedRecord({ ahead: true })
    injectVerdict(s, 'superseded')
    const restartedBob = makeMLSPeer({
      hub: s.hub,
      localDID: 'bob',
      recoverySecret: s.recoverySecret,
      options: { restartOf: s.bob, recovery },
    })
    s.peers.push(restartedBob)
    const { restartedAlice, strands } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    await finishAttempt(restartedAlice, s)
    expect(readRecoveryRecord(journal.record())?.publishID).not.toBe(record.publishID)
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    const next = { ...s, alice: restartedAlice }
    {
      const { restartedAlice, strands } = await restartAlice(next)
      await restartedAlice.peer.replay()
      expect(strands).toContainEqual(
        expect.objectContaining({
          kind: 'ahead',
          position: record.attempt.expectedHead,
        }),
      )
      await finishAttempt(restartedAlice, s)
      expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    }
  })

  test('a lost-successor clear preserves abandoned work behind an unresolved commit across restart', async () => {
    const { s, journal, record } = await seedRecord({ ahead: true })
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    const abandonedRecord = readRecoveryRecord(journal.record())
    if (abandonedRecord?.position == null) throw new Error('Missing abandoned publication')
    await restartedAlice.peer.dispose()
    await journal.put({
      ...record,
      publishID: crypto.randomUUID(),
      content: encodeRecoveryAttempt({ ...record.attempt, expectedHead: null }),
    })
    const next = { ...s, alice: restartedAlice }
    {
      const { restartedAlice } = await restartAlice(next)
      await restartedAlice.peer.replay()
      expect(readRecoveryRecord(journal.record())).toBeNull()
      expect((await restartedAlice.appOutbox.getCommitCursor())?.position).toBeNull()
      const afterClear = { ...s, alice: restartedAlice }
      {
        const { restartedAlice, strands } = await restartAlice(afterClear)
        await restartedAlice.peer.replay()
        expect(strands).toContainEqual(
          expect.objectContaining({ kind: 'ahead', position: record.attempt.expectedHead }),
        )
        expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
      }
    }
  })

  test('many abandoned replacements are pruned only behind the durable cursor', async () => {
    const { s, journal, record } = await seedRecord({ landed: false })
    await journal.clear(record.publishID)
    for (let cycle = 1; cycle <= 40; cycle += 1) {
      const position = String(cycle).padStart(12, '0')
      const publishID = crypto.randomUUID()
      await journal.put({ ...record, publishID })
      await journal.markAbandoned({ publishID, position })
    }
    const cursor = '000000000041'
    await s.alice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: cursor,
      epoch: s.alice.mls.epoch(),
    })
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    expect(await journal.abandoned()).toEqual([])
  })

  test('abandoned identities at and ahead of the durable cursor are never pruned', async () => {
    const { s, journal, record } = await seedRecord({ ahead: true })
    const { restartedAlice } = await restartAlice(s, { recoveryJournal: journal })
    await restartedAlice.peer.replay()
    const abandonedRecord = readRecoveryRecord(journal.record())
    if (abandonedRecord?.position == null) throw new Error('Missing abandoned publication')
    const identity = { position: abandonedRecord.position, identity: record.identity }
    expect(await journal.abandoned()).toEqual([identity])
    await restartedAlice.peer.dispose()
    await restartedAlice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      position: identity.position,
      epoch: restartedAlice.mls.epoch(),
    })
    const next = { ...s, alice: restartedAlice }
    {
      const { restartedAlice } = await restartAlice(next)
      await restartedAlice.peer.replay()
      expect(await journal.abandoned()).toEqual([identity])
    }
  })

  test('each restart grants one fresh publication', async () => {
    const s = await startUnconfirmedRecovery()
    injectVerdict(s, 'superseded')
    const { restartedAlice, strands } = await restartAlice(s)
    await restartedAlice.peer.replay()
    await finishAttempt(restartedAlice, s)
    const freshIn = readRecoveryRecord(restartedAlice.recoveryJournal?.record())?.attempt.freshIn
    expect(freshIn).toEqual(expect.any(String))
    expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    await restartedAlice.peer.dispose()
    const next = { ...s, alice: restartedAlice }
    {
      const { restartedAlice, strands } = await restartAlice(next)
      await restartedAlice.peer.replay()
      await finishAttempt(restartedAlice, s)
      expect(frames(s)).toHaveLength(3)
      expect(
        readRecoveryRecord(restartedAlice.recoveryJournal?.record())?.attempt.freshIn,
      ).not.toBe(freshIn)
      expect(strands.filter((value) => value.kind === 'own-unmerged')).toEqual([])
    }
  })

  test('restart adoption records the source epoch so a conflicting commit is a fork', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    const carol = makeMLSPeer({
      hub: s.hub,
      localDID: 'carol',
      recoverySecret: s.recoverySecret,
      options: { members: ['alice', 'bob', 'carol'], recovery },
    })
    s.peers.push(carol)
    const requestID = crypto.randomUUID()
    const request = await carol.mls.createRecoveryRequest({
      purpose: 'rejoin',
      requestID,
      deadlineMs: 600,
    })
    const held = await s.bob.mls.sealGroupInfo(request)
    s.alice.recoveryJournal?.crashAt({ method: 'clear', applied: false })
    const attempt = s.alice.peer.recover().catch(() => undefined)
    await drainUntil({
      done: () => s.alice.recoveryJournal?.crashed() === true,
      description: 'adopted recovery before clear',
    })
    await s.alice.peer.dispose()
    await attempt
    s.alice.recoveryJournal?.revive()
    const { restartedAlice } = await restartAlice(s)
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toBeNull()
    await s.bob.peer.resync()
    await carol.peer.resync()
    expect(carol.mls.epoch()).toBe(restartedAlice.mls.epoch())
    const pending = await carol.mls.applyRecovery({ sealed: held, requestID })
    if (pending == null || 'renewalRequired' in pending)
      throw new Error('Missing conflicting candidate')
    const commitDigest = digestAppliedCommit(pending.commit)
    const { sequenceID: position } = await s.hub.publish({
      senderDID: 'carol',
      topicID: s.topicID,
      retain: 'log',
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.commit,
        payload: encodeCommitFrame({ commit: pending.commit, sealedEntries: new Uint8Array() }),
      }),
    })
    await restartedAlice.peer.resync()
    await s.hub.publish({
      senderDID: 'carol',
      topicID: rendezvousTopic(s.recoverySecret),
      payload: encodeHandshakeFrame({
        kind: HANDSHAKE_KIND.recoveryConfirmRequest,
        payload: encodeRecoveryConfirmRequest({ requestID, request, position, commitDigest }),
      }),
    })
    await drainUntil({
      done: () =>
        s.hub.published.some(
          (frame) =>
            frame.senderDID === 'alice' &&
            decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
        ),
      description: 'superseded fork verdict',
    })
    const frame = s.hub.published.findLast(
      (frame) =>
        frame.senderDID === 'alice' &&
        decodeHandshakeFrame(frame.payload).kind === HANDSHAKE_KIND.recoveryVerdict,
    )
    if (frame == null) throw new Error('Missing verdict')
    const verdict = decodeRecoveryVerdict(decodeHandshakeFrame(frame.payload).payload)
    const opened = await carol.mls.openRecoveryVerdict({ requestID, sealed: verdict.sealed })
    expect(opened).toMatchObject({ verdict: { verdict: 'superseded', position, commitDigest } })
  })

  test('a delayed original publish and the restart republish land as one commit', async () => {
    const s = await prepareUnconfirmedRecovery()
    s.restorePublish()
    const publish = s.hub.publish.bind(s.hub)
    let heldPublishID: string | undefined
    let release: (() => Promise<{ sequenceID: string }>) | undefined
    vi.spyOn(s.hub, 'publish').mockImplementation((params) => {
      if (release == null && params.senderDID === 'alice' && params.topicID === s.topicID) {
        heldPublishID = params.publishID
        release = () => publish(params)
        return new Promise(() => {})
      }
      return publish(params)
    })
    void s.alice.peer.recover().catch(() => {})
    await drainUntil({ done: () => release != null, description: 'held recovery publish' })
    const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
    expect(heldPublishID).toBe(record?.publishID)
    const { restartedAlice } = await restartAlice(s)
    await restartedAlice.peer.replay()
    if (release == null) throw new Error('Missing delayed publish')
    const { sequenceID: position } = await release()
    expect(frames(s)).toHaveLength(1)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
      position,
      publishID: record?.publishID,
    })
    expect(frames(s)[0]?.sequenceID).toBe(position)
  })

  test('a failed abandon marker keeps the record open and publishes nothing', async () => {
    const s = await startUnconfirmedRecovery()
    await s.bob.peer.dispose()
    const journal = s.alice.recoveryJournal
    if (journal == null) throw new Error('Missing recovery journal')
    journal.failNext('markAbandoned')
    const marker = vi.spyOn(journal, 'markAbandoned')
    const before = frames(s).length
    const { restartedAlice } = await restartAlice(s)
    await drainUntil({
      done: () => marker.mock.calls.length === 1,
      description: 'startup abandon marker failed',
    })
    await expect(marker.mock.results[0]?.value).rejects.toThrow('Recovery journal write refused')
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())?.abandoned).toBe(false)
    expect(frames(s)).toHaveLength(before)
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
    })
  })

  test('a stale record behind the cursor is abandoned without stranding or publishing', async () => {
    const { s } = await crashAfterAdoption()
    const record = readRecoveryRecord(s.alice.recoveryJournal?.record())
    await s.bob.peer.commit({ build: buildLedgerCommit({ member: s.bob, tokens: [] }) })
    const position = s.hub.published.findLast((frame) => frame.topicID === s.topicID)?.sequenceID
    if (position == null || record == null) throw new Error('Missing later cursor')
    await s.alice.appOutbox.putCommitCursor({
      source: 'loopback:test',
      epoch: record.attempt.epoch,
      position,
    })
    const { restartedAlice, strands } = await restartAlice(s, {
      mls: createMemoryGroupMLS({
        restore: { ...s.alice.mls.snapshot(), lineage: 'other', recoveryReceipts: [] },
      }),
    })
    const before = frames(s).length
    await restartedAlice.peer.replay()
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
    })
    expect(strands).toEqual([])
    expect(frames(s)).toHaveLength(before)
  })
})
