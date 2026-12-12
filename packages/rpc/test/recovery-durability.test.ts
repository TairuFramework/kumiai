import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { RecoveryEvent, StrandObservation } from '../src/peer.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { memoryEntryID } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'
import { readRecoveryRecord } from './fixtures/recovery-record.js'
import { members, recovery, startUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

describe('recovery durability across peer replacement', { concurrent: false }, () => {
  test('an unconfirmed recovery keeps confirming its one commit without publishing another', async () => {
    const s = await startUnconfirmedRecovery()
    const beforeRetry = s.confirmations()
    const retry = s.alice.peer.recover()
    await drainUntil({
      done: () => s.confirmations() > beforeRetry,
      description: 'retried confirmation',
    })
    await vi.advanceTimersByTimeAsync(600)
    expect(await retry).toEqual({ advanced: false, reenact: [] })
    const commits = s.hub.published.filter(
      (f) => f.topicID === s.topicID && f.senderDID === 'alice',
    )
    expect(commits).toHaveLength(1)
    expect(new Set(s.asked.map((r) => `${r.position}/${r.commitDigest}`)).size).toBe(1)
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())).toMatchObject({
      position: commits[0]?.sequenceID,
      fingerprint: expect.any(Uint8Array),
    })
    expect(readRecoveryRecord(s.alice.recoveryJournal?.record())?.abandoned).toBe(false)
  })

  test('a restart without a responder abandons its recovery commit and publishes at most one more', async () => {
    const s = await startUnconfirmedRecovery()
    await s.alice.peer.dispose()
    await s.bob.peer.dispose()
    const strands: Array<StrandObservation> = []
    const events: Array<RecoveryEvent> = []
    const restartedAlice = makeMLSPeer({
      hub: s.hub,
      localDID: 'alice',
      recoverySecret: s.recoverySecret,
      options: {
        restartOf: s.alice,
        recovery,
        onStrand: (observation) => {
          strands.push(observation)
        },
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    s.peers.push(restartedAlice)
    await restartedAlice.peer.replay()
    await restartedAlice.peer.resync()
    await vi.advanceTimersByTimeAsync(5000)
    const commits = s.hub.published.filter(
      (f) => f.topicID === s.topicID && f.senderDID === 'alice',
    )
    expect(commits.length).toBeLessThanOrEqual(2)
    expect(commits).toHaveLength(1)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toMatchObject({
      abandoned: true,
    })
    expect(strands.filter((observation) => observation.kind === 'own-unmerged')).toEqual([])
    expect(events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'no-responder' }),
    )
    expect(restartedAlice.mls.epoch()).toBe(1)
  })

  test('a restart with a responder online completes a fresh recovery through confirmation', async () => {
    const s = await startUnconfirmedRecovery()
    s.restorePublish()
    await s.alice.peer.dispose()
    await s.bob.peer.dispose()
    const strands: Array<StrandObservation> = []
    const events: Array<RecoveryEvent> = []
    const restartedAlice = makeMLSPeer({
      hub: s.hub,
      localDID: 'alice',
      recoverySecret: s.recoverySecret,
      options: {
        restartOf: s.alice,
        recovery,
        onStrand: (observation) => {
          strands.push(observation)
        },
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    s.peers.push(restartedAlice)
    await restartedAlice.peer.replay()
    await restartedAlice.peer.resync()
    for (let round = 0; round < 2; round += 1) {
      const attempt = restartedAlice.peer.recover()
      await vi.advanceTimersByTimeAsync(200)
      expect(await attempt).toEqual({ advanced: false, reenact: [] })
    }
    expect(events.filter((event) => event.phase === 'failed')).toHaveLength(2)
    expect(events.filter((event) => event.phase === 'failed')).toEqual([
      expect.objectContaining({ reason: 'no-responder' }),
      expect.objectContaining({ reason: 'no-responder' }),
    ])
    const restartedBob = makeMLSPeer({
      hub: s.hub,
      localDID: 'bob',
      recoverySecret: s.recoverySecret,
      options: { restartOf: s.bob, recovery },
    })
    s.peers.push(restartedBob)
    const done = restartedAlice.peer.recover()
    let settled = false
    void done.then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    for (let round = 0; round < 10 && !settled; round += 1) {
      await drainUntil({ done: () => settled, description: 'fresh recovery confirmed' })
      await vi.advanceTimersByTimeAsync(200)
    }
    expect((await done).advanced).toBe(true)
    expect(
      s.hub.published.filter((f) => f.topicID === s.topicID && f.senderDID === 'alice'),
    ).toHaveLength(2)
    expect(restartedAlice.mls.epoch()).toBe(3)
    expect(restartedBob.mls.epoch()).toBe(3)
    expect(readRecoveryRecord(restartedAlice.recoveryJournal?.record())).toBeNull()
    expect(strands.filter((observation) => observation.kind === 'own-unmerged')).toEqual([])
  })

  test('entries owed after an automatic heal remain available after restart', async () => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    hub.acceptAtAnyHead()
    const recoverySecret = new Uint8Array(32).fill(0xe2)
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
    hub.hideFrom('carol', loserSeq)
    hub.hideFrom('bob', winnerSeq)
    const carol = makeMLSPeer({
      hub,
      localDID: 'carol',
      recoverySecret,
      options: { members, recovery },
    })
    const events: Array<RecoveryEvent> = []
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        members,
        recovery,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    peers.push(carol, bob)
    await drainUntil({
      done: () => carol.mls.epoch() === 2 && bob.mls.epoch() === 2,
      description: 'both fork branches applied',
    })
    expect(bob.mls.ledgerIDs()).toEqual([memoryEntryID(owed)])

    hub.revealTo('bob', winnerSeq)
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(recoverySecret),
      payload: new Uint8Array([0]),
    })
    await drainUntil({
      done: () =>
        events.some((event) => event.phase === 'succeeded' && event.trigger === 'automatic'),
      description: 'automatic heal completed without draining owed entries',
    })
    expect(bob.mls.ledgerIDs()).toEqual([memoryEntryID(winner)])
    expect(bob.mls.epoch()).toBe(carol.mls.epoch())
    await bob.peer.dispose()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, recovery },
    })
    peers.push(restarted)
    const { reenact = [] } = await restarted.peer.replay()
    expect(reenact, 'the host must receive the entry still owed after healing').toEqual([owed])
  })
})
