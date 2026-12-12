import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import type { RecoveryEvent } from '../src/peer.js'
import { encodeOwedIntent } from '../src/recovery-record.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'
import { readOwedIntent, readRecoveryRecord } from './fixtures/recovery-record.js'
import { members, recovery } from './fixtures/unconfirmed-recovery.js'

type HealOptions = { silentLedger?: boolean }

async function healWithOwedEntry({ silentLedger = false }: HealOptions = {}) {
  controlRecoveryClock(5)
  const hub = new FakeHub()
  hub.acceptAtAnyHead()
  const recoverySecret = new Uint8Array(32).fill(0xe2)
  const winner = 'role:carol=admin'
  const owed = 'role:bob=admin'
  const peers: Array<TestPeer> = []
  const events: Array<RecoveryEvent> = []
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
  let serving = !silentLedger
  const carol = makeMLSPeer({
    hub,
    localDID: 'carol',
    recoverySecret,
    options: {
      members,
      recovery,
      mls: createMemoryGroupMLS({
        localDID: 'carol',
        recoverySecret,
        members,
        epoch: 1,
        serveLedger: (ledger) => (serving ? ledger : []),
      }),
    },
  })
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
    description: 'fork branches applied',
  })
  const trigger = async () => {
    hub.revealTo('bob', winnerSeq)
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(recoverySecret),
      payload: new Uint8Array([0]),
    })
  }
  const completed = async () => {
    await drainUntil({
      done: () => events.some((event) => event.phase === 'succeeded' || event.phase === 'failed'),
      description: 'heal completed',
    })
  }
  const restart = async () => {
    await bob.peer.dispose()
    bob.recoveryJournal?.revive()
    serving = true
    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, recovery },
    })
    peers.push(restarted)
    return restarted
  }
  return {
    hub,
    recoverySecret,
    winner,
    owed,
    carol,
    bob,
    events,
    peers,
    trigger,
    completed,
    restart,
  }
}

describe('durable owed entries', { concurrent: false }, () => {
  test('the owed-entries intent is written before the healed state is adopted', async () => {
    const s = await healWithOwedEntry()
    s.bob.recoveryJournal?.crashAt({ method: 'putIntent', applied: true, occurrence: 1 })
    await s.trigger()
    await s.completed()
    expect(s.bob.recoveryJournal?.crashed()).toBe(true)
    expect(s.bob.mls.epoch()).toBe(2)
    expect((await s.bob.anchorStore.load())?.pending).toBeUndefined()
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.awaitingBootstrap?.entries).toContain(
      s.owed,
    )
  })

  test('unadopted bootstrap entries remain in flight across successive restarts', async () => {
    const s = await healWithOwedEntry()
    const journal = s.bob.recoveryJournal
    if (journal == null) throw new Error('Missing journal')
    journal.crashAt({ method: 'putIntent', applied: true })
    await s.trigger()
    await s.completed()
    await s.bob.peer.dispose()
    await s.carol.peer.dispose()
    journal.revive()
    let previous = s.bob
    for (let restart = 0; restart < 2; restart += 1) {
      const events: Array<RecoveryEvent> = []
      const bob = makeMLSPeer({
        hub: s.hub,
        localDID: 'bob',
        recoverySecret: s.recoverySecret,
        options: {
          restartOf: previous,
          recovery,
          onRecovery: (event) => {
            events.push(event)
          },
        },
      })
      s.peers.push(bob)
      expect((await bob.peer.replay()).reenact).toBeUndefined()
      expect(events.filter((event) => event.phase === 'bootstrapped')).toEqual([])
      expect(readOwedIntent(journal.intent())).toMatchObject({
        awaitingBootstrap: null,
        inFlight: expect.arrayContaining([s.owed]),
      })
      await bob.peer.dispose()
      previous = bob
    }
  })

  test('entries owed after a heal survive the publication record being cleared', async () => {
    const s = await healWithOwedEntry()
    await s.trigger()
    await s.completed()
    expect(readRecoveryRecord(s.bob.recoveryJournal?.record())).toBeNull()
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.owed).toEqual([s.owed])
    const restarted = await s.restart()
    expect((await restarted.peer.replay()).reenact).toEqual([s.owed])
  })

  test('a drain completes the intent durably', async () => {
    const s = await healWithOwedEntry()
    await s.trigger()
    await s.completed()
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.owed).toEqual([s.owed])
    expect((await s.bob.peer.replay()).reenact).toEqual([s.owed])
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())).toBeNull()
    expect((await s.bob.peer.replay()).reenact).toBeUndefined()
  })

  test('a failing drain completion hands nothing out and keeps the entries owed', async () => {
    const s = await healWithOwedEntry()
    await s.trigger()
    await s.completed()
    s.bob.recoveryJournal?.failNext('clearIntent')
    expect((await s.bob.peer.replay()).reenact).toBeUndefined()
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.owed).toEqual([s.owed])
    expect((await s.bob.peer.replay()).reenact).toEqual([s.owed])
  })

  test('an intent write failure stops the heal before adoption', async () => {
    const s = await healWithOwedEntry()
    s.bob.recoveryJournal?.failNext('putIntent')
    await s.trigger()
    await s.completed()
    expect(s.events).toContainEqual(expect.objectContaining({ phase: 'failed', reason: 'error' }))
    expect(s.events.some((event) => event.phase === 'succeeded')).toBe(false)
    expect(s.bob.mls.epoch()).toBe(2)
    expect((await s.bob.peer.recover()).advanced).toBe(true)
  })

  test('a failing intent filter keeps the bootstrap wait until a later drain', async () => {
    const s = await healWithOwedEntry()
    s.bob.recoveryJournal?.crashAt({ method: 'putIntent', applied: false, occurrence: 2 })
    await s.trigger()
    await s.completed()
    expect(s.bob.recoveryJournal?.crashed()).toBe(true)
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.awaitingBootstrap?.entries).toContain(
      s.owed,
    )
    const restarted = await s.restart()
    expect((await restarted.peer.replay()).reenact).toEqual([s.owed])
  })

  test('a restart after a failed bootstrap still owes the pre-heal entries', async () => {
    const s = await healWithOwedEntry({ silentLedger: true })
    await s.trigger()
    await drainUntil({ done: () => s.bob.mls.epoch() > 2, description: 'candidate adopted' })
    await vi.advanceTimersByTimeAsync(600)
    await s.completed()
    expect(s.events).toContainEqual(
      expect.objectContaining({ phase: 'failed', reason: 'bootstrap-failed' }),
    )
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())?.awaitingBootstrap?.entries).toContain(
      s.owed,
    )
    const restarted = await s.restart()
    expect((await restarted.peer.replay()).reenact).toEqual([s.owed])
  })

  test('two successive heals with owed entries hand out both', async () => {
    const s = await healWithOwedEntry()
    await s.trigger()
    await s.completed()
    await s.bob.peer.dispose()
    await s.carol.peer.dispose()
    const epoch = s.bob.mls.epoch()
    const owed2 = 'role:alice=admin'
    const ledgerBefore = await s.bob.mls.getLedger()
    const { sequenceID: winnerSeq } = await publishCommit({
      hub: s.hub,
      senderDID: 'xavier',
      recoverySecret: s.recoverySecret,
      epoch,
      ledgerBefore,
    })
    const { sequenceID: loserSeq } = await publishCommit({
      hub: s.hub,
      senderDID: 'yolanda',
      recoverySecret: s.recoverySecret,
      epoch,
      ledgerBefore,
      entries: [owed2],
    })
    s.hub.hideFrom('carol', loserSeq)
    s.hub.hideFrom('bob', winnerSeq)
    const carol = makeMLSPeer({
      hub: s.hub,
      localDID: 'carol',
      recoverySecret: s.recoverySecret,
      options: { restartOf: s.carol, recovery },
    })
    const events: Array<RecoveryEvent> = []
    const bob = makeMLSPeer({
      hub: s.hub,
      localDID: 'bob',
      recoverySecret: s.recoverySecret,
      options: {
        restartOf: s.bob,
        recovery,
        onRecovery: (event) => {
          events.push(event)
        },
      },
    })
    s.peers.push(carol, bob)
    await drainUntil({
      done: () => carol.mls.epoch() === epoch + 1 && bob.mls.epoch() === epoch + 1,
      description: 'second fork applied',
    })
    s.hub.revealTo('bob', winnerSeq)
    await s.hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(s.recoverySecret),
      payload: new Uint8Array([0]),
    })
    await drainUntil({
      done: () => events.some((event) => event.phase === 'succeeded'),
      description: 'second heal completed',
    })
    expect((await bob.peer.replay()).reenact).toEqual([s.owed, owed2])
  })

  test('a drain racing an automatic heal hands every owed entry out exactly once', async () => {
    const s = await healWithOwedEntry()
    const recovery = s.bob.peer.recover()
    await s.trigger()
    const [recovered, replayed] = await Promise.all([recovery, s.bob.peer.replay()])
    const final = await s.bob.peer.replay()
    expect([...recovered.reenact, ...(replayed.reenact ?? []), ...(final.reenact ?? [])]).toEqual([
      s.owed,
    ])
    expect(readOwedIntent(s.bob.recoveryJournal?.intent())).toBeNull()
    expect(s.bob.recoveryJournal?.trace()).toContain('clearIntent')
  })

  test('a failing intent read at startup rejects replay instead of dropping owed entries', async () => {
    const s = await healWithOwedEntry()
    await s.bob.recoveryJournal?.putIntent(
      encodeOwedIntent({ owed: [s.owed], awaitingBootstrap: null }),
    )
    s.bob.recoveryJournal?.failNext('getIntent')
    const restarted = await s.restart()
    await expect(restarted.peer.replay()).rejects.toThrow('Recovery journal write refused')
  })
})
