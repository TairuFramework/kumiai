import { afterEach, expect, test, vi } from 'vitest'

import { digestAppliedCommit } from '../src/classify.js'
import { decodeCommitFrame } from '../src/commit-frame.js'
import { forkEventID } from '../src/control/safety.js'
import { asLogPosition } from '../src/cursor.js'
import { decodeHandshakeFrame, encodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import type { RecoveryEvent, StrandObservation } from '../src/peer.js'
import { APP_TOPIC_LABEL, commitTopic, rendezvousTopic } from '../src/topic.js'
import {
  encodeSignedRecoveryConfirmation,
  publishCommit,
  publishNextCommit,
} from './fixtures/commits.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryHostDatabase } from './fixtures/host-db.js'
import { createMemoryGroupMLS, memoryAuthenticator } from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'
import { controlRecoveryClock, drainUntil } from './fixtures/recovery-clock.js'

const secret = new Uint8Array(32).fill(19)
const peers: Array<TestPeer> = []
afterEach(async () => {
  await Promise.all(
    peers.splice(0).map(async ({ peer }) => {
      await peer.dispose()
      await peer.drained()
    }),
  )
  vi.restoreAllMocks()
})
function member(hub: FakeHub, options: MakeMLSPeerOptions = {}) {
  const peer = makeMLSPeer(hub, 'bob', secret, options)
  peers.push(peer)
  return peer
}

test('a mismatched durable commit cursor is discarded before the first fetch', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const database = createMemoryHostDatabase()
  const store = database.control('bob', { groupID: 'memory-group', incarnation: 1 })
  await store.apply(
    { cursor: { position: asLogPosition('stale-position'), epoch: 8 } },
    'stale-cursor',
  )
  const fetch = vi.spyOn(hub, 'fetchTopic')
  const bob = member(hub, { database, epoch: 1 })
  await bob.peer.resync()
  const calls = fetch.mock.calls
    .map(([params]) => params)
    .filter((params) => params.topicID === commitTopic(secret))
  expect(calls.length).toBeGreaterThan(0)
  expect(calls[0]?.after).toBeUndefined()
  expect((await store.load()).cursor).toBeNull()
})

test('a restart preserves incomplete coverage after stepping over an ahead claim', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const database = createMemoryHostDatabase()
  const store = database.control('bob', { groupID: 'memory-group', incarnation: 1 })
  const recovery = { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 60_000 }
  const strands: Array<StrandObservation> = []
  const bob = member(hub, {
    database,
    members: ['alice', 'bob'],
    recovery,
    onStrand: (observation) => {
      strands.push(observation)
    },
  })
  await bob.peer.resync()
  const applied = await publishCommit({
    authenticator: memoryAuthenticator(bob.mls),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
  })
  await drainUntil(async () => (await bob.mls.readEpoch()) === 2, 'applied commit')
  expect((await store.load()).cursor).toEqual({ position: applied.sequenceID, epoch: 2 })
  const ahead = await publishCommit({
    authenticator: memoryAuthenticator(bob.mls),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 5,
  })
  await drainUntil(() => strands.length === 1, 'ahead strand')
  expect(strands[0]).toMatchObject({ position: ahead.sequenceID, kind: 'ahead' })
  expect((await store.load()).cursor).toEqual({
    position: ahead.sequenceID,
    epoch: 2,
    incomplete: true,
  })
  await bob.peer.dispose()
  await bob.peer.drained()
  peers.splice(peers.indexOf(bob), 1)
  const restarted: Array<StrandObservation> = []
  const again = member(hub, {
    restartOf: bob,
    recovery,
    onStrand: (observation) => {
      restarted.push(observation)
    },
  })
  await again.peer.resync()
  expect(restarted).toEqual([])
  expect((await store.load()).cursor).toEqual({
    position: ahead.sequenceID,
    epoch: 2,
    incomplete: true,
  })
})

test('past divergence advances the durable cursor and preserves history across restart', async () => {
  const hub = new FakeHub()
  hub.acceptAtAnyHead()
  const members = ['alice', 'bob', 'carol']
  const recovery = { timeoutMs: 10, deadlineMs: 30, getDelayMs: () => 60_000 }
  const winner = await publishCommit({
    authenticator: memoryAuthenticator(
      createMemoryGroupMLS({ recoverySecret: secret, epoch: 1, members, localDID: 'carol' }),
    ),
    hub,
    senderDID: 'carol',
    recoverySecret: secret,
    epoch: 1,
    entries: ['role:carol=admin'],
  })
  const loser = await publishCommit({
    authenticator: memoryAuthenticator(
      createMemoryGroupMLS({ recoverySecret: secret, epoch: 1, members, localDID: 'carol' }),
    ),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
    entries: ['role:alice=admin'],
  })
  hub.hideFrom('bob', winner.sequenceID)
  const database = createMemoryHostDatabase()
  const store = database.control('bob', { groupID: 'memory-group', incarnation: 1 })
  const strands: Array<StrandObservation> = []
  const bob = member(hub, {
    database,
    members,
    recovery,
    onStrand: (observation) => {
      strands.push(observation)
    },
  })
  await vi.waitFor(() => expect(bob.mls.epoch()).toBe(2))
  expect((await store.load()).cursor).toEqual({ position: loser.sequenceID, epoch: 2 })
  const before = await store.load()
  hub.revealTo('bob', winner.sequenceID)
  await hub.publish({
    senderDID: 'zoe',
    topicID: commitTopic(secret),
    payload: new Uint8Array([0]),
  })
  await vi.waitFor(() =>
    expect(strands.map((strand) => strand.kind)).toEqual(['past-epoch-divergence']),
  )
  expect((await store.load()).cursor).toEqual({ position: loser.sequenceID, epoch: 2 })
  expect((await store.load()).strand).toBeNull()
  expect((await store.load()).forkHalt).toBeNull()
  await bob.peer.dispose()
  await bob.peer.drained()
  peers.splice(peers.indexOf(bob), 1)
  const recoveries: Array<RecoveryEvent> = []
  const again = member(hub, {
    restartOf: bob,
    members,
    recovery,
    onRecovery: (event) => {
      recoveries.push(event)
    },
  })
  await again.peer.replay()
  expect(recoveries).toEqual([])
  expect((await again.control.load()).cursor).toEqual({ position: loser.sequenceID, epoch: 2 })
  expect((await again.control.load()).applied).toEqual(before.applied)
  expect(again.controlWalk.safetyHold()).toBeNull()
})

test('a stored fork halt keeps the epoch and cursor despite an available responder', async () => {
  const hub = new FakeHub()
  const members = ['alice', 'bob', 'carol']
  const carol = makeMLSPeer(hub, 'carol', secret, { epoch: 2, members })
  peers.push(carol)
  await carol.peer.replay()
  const bob = member(hub, { epoch: 3, members })
  await bob.peer.replay()
  const before = await bob.control.load()
  await bob.controlWalk.haltFork({
    kind: 'digest-divergence',
    epoch: 2,
    position: '000000000001',
    localDigest: 'retained-branch',
    remoteDigest: 'competing-branch',
  })
  await bob.peer.dispose()
  await bob.peer.drained()
  const recovery = vi.fn()
  const again = member(hub, { restartOf: bob, onRecovery: recovery })
  await again.peer.replay()
  expect(again.mls.epoch()).toBe(3)
  expect((await again.control.load()).cursor).toEqual(before.cursor)
  expect((await again.control.load()).applied).toEqual(before.applied)
  expect(recovery).not.toHaveBeenCalled()
  expect(again.controlWalk.safetyHold()).toBe('fork-halted')
})

test.each(['retention-gap', 'unprocessable-gap'] as const)(
  'a persisted %s strand heals on restart and clears on the eligible branch',
  async (reason) => {
    controlRecoveryClock(5)
    const hub = new FakeHub()
    const members = ['alice', 'bob', 'carol']
    const recovery = { timeoutMs: 60, deadlineMs: 250, getDelayMs: () => 5 }
    const carol = makeMLSPeer(hub, 'carol', secret, { epoch: 3, members, recovery })
    peers.push(carol)
    await carol.peer.resync()
    const bob = member(hub, { epoch: 3, members, recovery })
    await bob.peer.resync()
    await bob.peer.dispose()
    await bob.peer.drained()
    peers.splice(peers.indexOf(bob), 1)
    await bob.control.apply(
      { cursor: { position: null, epoch: 3, stranded: true }, strand: { reason } },
      'persisted-gap-strand',
    )
    const events: Array<RecoveryEvent> = []
    const again = member(hub, {
      restartOf: bob,
      members,
      recovery,
      onRecovery: (event) => {
        events.push(event)
      },
    })
    if (reason === 'retention-gap') {
      await again.peer.replay()
      expect((await again.control.load()).cursor?.stranded).not.toBe(true)
      expect((await again.control.load()).cursor?.incomplete).toBe(true)
      expect((await again.control.load()).strand).toBeNull()
      await vi.advanceTimersByTimeAsync(1000)
    }
    await vi.waitFor(() =>
      expect(
        events.some((event) => event.phase === 'started' && event.trigger === 'automatic'),
      ).toBe(true),
    )
    await drainUntil(() => events.some((event) => event.phase === 'succeeded'), 'rejoin')
    expect(await again.mls.readEpoch()).toBe(4)
    expect((await again.control.load()).cursor?.stranded).toBeUndefined()
    expect((await again.control.load()).strand).toBeNull()
    await again.peer.commit(buildLedgerCommit(again, []))
    expect(await again.mls.readEpoch()).toBe(5)
  },
)

test('a persisted retention-gap strand with a fork halt never heals on restart', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const bob = member(hub)
  await bob.peer.resync()
  await bob.peer.dispose()
  await bob.peer.drained()
  peers.splice(peers.indexOf(bob), 1)
  await bob.control.apply(
    {
      cursor: { position: null, epoch: 1, stranded: true },
      strand: { reason: 'retention-gap' },
      forkHalt: {
        eventID: forkEventID(bob.control.key),
        detectedAt: Date.now(),
        evidence: {
          kind: 'unexplained-own-commit',
          epoch: 1,
          position: '000000000001',
          digest: 'unexplained-commit',
        },
      },
    },
    'persisted-held-strand',
  )
  const before = await bob.control.load()
  const events: Array<RecoveryEvent> = []
  const again = member(hub, {
    restartOf: bob,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  const requests = vi.spyOn(again.mls, 'createRecoveryRequest')
  const prepare = vi.spyOn(again.mls, 'prepareRecovery')
  await again.peer.replay()
  await vi.advanceTimersByTimeAsync(120_000)
  await again.peer.replay()
  expect(again.controlWalk.safetyHold()).toBe('fork-halted')
  expect(events).toEqual([])
  expect(requests).not.toHaveBeenCalled()
  expect(prepare).not.toHaveBeenCalled()
  expect(await again.control.load()).toEqual(before)
  expect(hub.published).toEqual([])
})

test.each(['fork-losing', 'fork-winning'] as const)(
  'a persisted legacy %s strand without a safety hold never heals on restart',
  async (kind) => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const bob = member(hub)
    await bob.peer.resync()
    await bob.peer.dispose()
    await bob.peer.drained()
    peers.splice(peers.indexOf(bob), 1)
    const strand = { reason: 'lost-state' as const, kind }
    await bob.control.apply(
      { cursor: { position: null, epoch: 1, stranded: true }, strand },
      'persisted-legacy-strand',
    )
    const before = await bob.control.load()
    const events: Array<RecoveryEvent> = []
    const again = member(hub, {
      restartOf: bob,
      onRecovery: (event) => {
        events.push(event)
      },
    })
    const requests = vi.spyOn(again.mls, 'createRecoveryRequest')
    const prepare = vi.spyOn(again.mls, 'prepareRecovery')
    await again.peer.replay()
    await vi.advanceTimersByTimeAsync(120_000)
    await again.peer.replay()
    expect(again.controlWalk.safetyHold()).toBeNull()
    expect(events).toEqual([])
    expect(requests).not.toHaveBeenCalled()
    expect(prepare).not.toHaveBeenCalled()
    expect(await again.control.load()).toEqual(before)
    expect(hub.published).toEqual([])
  },
)

test('an ordinary rejoin captures a new app anchor', async () => {
  controlRecoveryClock(5)
  const hub = new FakeHub()
  const members = ['alice', 'bob', 'carol']
  const recovery = { timeoutMs: 60, deadlineMs: 250, getDelayMs: () => 5 }
  const carol = makeMLSPeer(hub, 'carol', secret, { epoch: 3, members, recovery })
  peers.push(carol)
  await carol.peer.resync()
  const bob = member(hub, { epoch: 3, members, recovery })
  await bob.peer.resync()
  const exportSecret = vi.spyOn(bob.crypto, 'exportSecret')
  expect((await bob.peer.recover()).advanced).toBe(true)
  expect(await bob.mls.readEpoch()).toBe(4)
  expect(exportSecret).toHaveBeenCalledWith({ label: APP_TOPIC_LABEL })
})

test('an unlanded same-number anchor record found at startup keeps the anchor', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const recovery = { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 60_000 }
  const bob = member(hub, { members: ['alice', 'bob'], recovery })
  await bob.peer.resync()
  await bob.peer.dispose()
  await bob.peer.drained()
  peers.splice(peers.indexOf(bob), 1)
  const slot = await bob.anchorStore.load()
  if (slot == null) throw new Error('Missing anchor')
  // A forced rejoin that would land on its old epoch number, interrupted before it resolved.
  await bob.anchorStore.save({
    anchor: slot.anchor,
    pending: {
      epochBefore: 1,
      epochAfter: 1,
      rosterBefore: ['alice', 'bob'],
      forced: true,
      advance: 'same-number-rejoin',
    },
  })
  const events: Array<RecoveryEvent> = []
  const again = member(hub, {
    restartOf: bob,
    members: ['alice', 'bob'],
    recovery,
    onRecovery: (event) => {
      events.push(event)
    },
  })
  await again.peer.replay()
  expect((await again.anchorStore.load())?.pending).toBeUndefined()
  expect(again.peer.anchorEpoch()).toBe(1)
  await again.peer.commit(buildLedgerCommit(again, []))
  expect(events).toEqual([])
})

test('incomplete ledgers skip commit processing and later wakeups can retry', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const bob = member(hub, { recovery: { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 0 } })
  await bob.peer.resync()
  const requests = vi.spyOn(bob.mls, 'createRecoveryRequest')
  const process = vi.spyOn(bob.mls, 'processCommit')
  const complete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
  vi.spyOn(bob.mls, 'openSealedLedger').mockResolvedValue(null)
  const author = createMemoryGroupMLS({ recoverySecret: secret })
  author.restoreState(bob.mls.serializeState())
  await publishNextCommit(author, {
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
  })
  const retry = bob.peer.resync()
  await drainUntil(() => complete.mock.calls.length > 0, 'ledger check')
  await vi.advanceTimersByTimeAsync(50)
  await retry
  expect(requests).toHaveBeenCalledWith({
    requestID: expect.any(String),
    deadlineMs: 100,
    comparisonEpoch: undefined,
  })
  expect(process).not.toHaveBeenCalled()
  expect(await bob.mls.readEpoch()).toBe(1)
  complete.mockResolvedValue(true)
  // The next commit delivery is the later wakeup: its pull walks the skipped commit as well.
  await publishNextCommit(author, {
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 2,
  })
  await drainUntil(() => process.mock.calls.length === 2, 'retried commit processing')
  expect(await bob.mls.readEpoch()).toBe(3)
})

test('an incomplete ledger retries the skipped commit on its own backoff in a quiet group', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const bob = member(hub, { recovery: { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 0 } })
  await bob.peer.resync()
  const process = vi.spyOn(bob.mls, 'processCommit')
  const complete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
  vi.spyOn(bob.mls, 'openSealedLedger').mockResolvedValue(null)
  await publishCommit({
    authenticator: memoryAuthenticator(bob.mls),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
  })
  await drainUntil(() => complete.mock.calls.length > 0, 'ledger check')
  await vi.advanceTimersByTimeAsync(100)
  expect(process).not.toHaveBeenCalled()
  // No later delivery: the responder comes back and only the retry timer can find it.
  complete.mockResolvedValue(true)
  await vi.advanceTimersByTimeAsync(1000)
  await drainUntil(() => process.mock.calls.length === 1, 'retried commit processing')
  expect(await bob.mls.readEpoch()).toBe(2)
})

test('a strand found by the ledger retry starts a heal', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const events: Array<RecoveryEvent> = []
  const bob = member(hub, {
    recovery: { timeoutMs: 50, deadlineMs: 100, getDelayMs: () => 0 },
    onRecovery: (event) => {
      events.push(event)
    },
  })
  await bob.peer.resync()
  const complete = vi.spyOn(bob.mls, 'isLedgerComplete').mockResolvedValue(false)
  vi.spyOn(bob.mls, 'openSealedLedger').mockResolvedValue(null)
  await publishCommit({
    authenticator: memoryAuthenticator(bob.mls),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 5,
  })
  await drainUntil(() => complete.mock.calls.length > 0, 'ledger check')
  await vi.advanceTimersByTimeAsync(100)
  expect(events).toEqual([])
  complete.mockResolvedValue(true)
  await vi.advanceTimersByTimeAsync(1000)
  await drainUntil(() => events.some((event) => event.phase === 'started'), 'heal start')
})

test('a walker without an applied epoch record stays silent for an external history commit', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const published = await publishCommit({
    authenticator: memoryAuthenticator(
      createMemoryGroupMLS({ recoverySecret: secret, epoch: 1, localDID: 'bob' }),
    ),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
    external: true,
  })
  const bob = member(hub, { epoch: 2, members: ['alice', 'bob'] })
  await bob.peer.resync()
  const verdict = vi.spyOn(bob.mls, 'sealRecoveryVerdict')
  const requester = createMemoryGroupMLS({ localDID: 'alice', members: ['alice', 'bob'] })
  const { request } = await requester.createRecoveryRequest({ requestID: 'history' })
  const verify = vi
    .spyOn(bob.mls, 'verifyRecoveryRequest')
    .mockImplementation(requester.verifyRecoveryRequest)
  const message = hub.published[0]
  if (message == null) throw new Error('Missing published commit')
  const framed = decodeHandshakeFrame(message.payload)
  if (framed == null) throw new Error('Missing frame')
  const commit = decodeCommitFrame(framed.payload).commit
  await hub.publish({
    senderDID: 'alice',
    topicID: rendezvousTopic(secret),
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.recoveryConfirmRequest,
      payload: await encodeSignedRecoveryConfirmation(requester, {
        requestID: 'history',
        request,
        position: published.sequenceID,
        commitDigest: digestAppliedCommit(commit),
        commit,
      }),
    }),
  })
  await drainUntil(() => verify.mock.calls.length > 0, 'confirmation request')
  await bob.peer.resync()
  await vi.advanceTimersByTimeAsync(0)
  expect(verdict).not.toHaveBeenCalled()
})

test('a removed live peer refuses log dispatch with a removal error', async () => {
  controlRecoveryClock()
  const hub = new FakeHub()
  const bob = member(hub, { members: ['alice', 'bob'] })
  await bob.peer.resync()
  await publishCommit({
    authenticator: memoryAuthenticator(bob.mls),
    hub,
    senderDID: 'alice',
    recoverySecret: secret,
    epoch: 1,
    removes: ['bob'],
  })
  await bob.peer.resync()
  await expect(
    bob.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'removed' } }),
  ).rejects.toMatchObject({ name: 'PeerRemovedError' })
  expect(await bob.appOutbox.list()).toEqual([])
})
