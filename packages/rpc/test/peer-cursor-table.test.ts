import {
  controlRecoveryClock,
  createMemoryRecoveryJournal,
  drainUntil,
  FakeHub,
} from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { decodeHandshakeFrame, HANDSHAKE_KIND } from '../src/handshake.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { encodeMemoryCommit, memoryEntryID } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

describe('recovery journal', () => {
  const flush = (ms = 30) => new Promise((r) => setTimeout(r, ms))

  type WaitForParams = {
    condition: () => boolean
    description: string
    timeoutMs?: number
  }

  async function waitFor({ condition, description, timeoutMs = 3000 }: WaitForParams) {
    const start = performance.now()
    while (!condition()) {
      if (performance.now() - start > timeoutMs) {
        throw new Error(`Timeout waiting for ${description} after ${timeoutMs}ms`)
      }
      await new Promise((r) => setTimeout(r, 5))
    }
  }

  function heals(hub: FakeHub, recoverySecret: Uint8Array): Array<unknown> {
    const topic = rendezvousTopic(recoverySecret)
    return hub.published.filter((m) => {
      if (m.topicID !== topic) return false
      try {
        return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
      } catch {
        return false
      }
    })
  }

  const fastRecovery = { timeoutMs: 100, getDelayMs: () => 5, deadlineMs: 300 }

  const members = ['alice', 'bob', 'carol']

  describe('a peer that meets its own un-merged commit', { concurrent: false }, () => {
    test('heals, and its epoch advances — with no journal to repair it', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x41)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })

      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery: fastRecovery },
      })
      await waitFor({
        condition: () => bob.mls.epoch() === 2,
        description: "bob applies alice's orphaned commit",
      })
      expect(bob.mls.epoch()).toBe(2)

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery: fastRecovery },
      })
      await waitFor({
        condition: () => alice.mls.epoch() === 3 && bob.mls.epoch() === 3,
        description: 'alice heals and the group advances to epoch 3',
      })

      expect(alice.mls.epoch()).toBe(3)
      expect(bob.mls.epoch()).toBe(3)
      expect(heals(hub, rs)).toHaveLength(1)

      expect(alice.mls.seen()).toBe(0)
      expect(alice.mls.commits()).toBe(0)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })

    test('applies none of the commits it jumped over, and heals only once', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x42)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery: fastRecovery },
      })
      await waitFor({
        condition: () => bob.mls.epoch() === 2,
        description: "bob applies alice's orphaned commit",
      })
      const token = 'signed-token: bob enacted this while alice was dead'
      await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: [token] }) })
      await waitFor({
        condition: () => bob.mls.epoch() === 3,
        description: "bob's own commit lands at epoch 3",
      })
      expect(bob.mls.epoch()).toBe(3)

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery: fastRecovery },
      })
      await waitFor({
        condition: () =>
          alice.mls.epoch() === 4 && bob.mls.epoch() === 4 && alice.mls.ledgerIDs().length === 1,
        description: 'alice heals to epoch 4 and refolds the ledger',
      })

      expect(alice.mls.epoch()).toBe(4)
      expect(bob.mls.epoch()).toBe(4)
      expect(alice.mls.seen()).toBe(0)
      expect(alice.mls.commits()).toBe(0)
      expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
      expect(heals(hub, rs)).toHaveLength(1)

      await publishCommit({ hub, senderDID: 'zoe', recoverySecret: rs, epoch: 4 })
      await waitFor({
        condition: () => alice.mls.epoch() === 5,
        description: "zoe's commit reaches alice and applies",
      })
      expect(alice.mls.seen()).toBe(1)
      expect(alice.mls.commits()).toBe(1)
      expect(alice.mls.epoch()).toBe(5)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('a hostile commit cannot make an honest peer do expensive work', {
    concurrent: false,
  }, () => {
    const removed = (did: string): boolean => did !== 'mallory'

    test('a removed member’s policy-refused commit is poison, and nobody heals', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x43)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { acceptsCommitter: removed, recovery: fastRecovery },
      })
      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: {
          acceptsCommitter: removed,
          recovery: fastRecovery,
        },
      })
      await flush()

      await publishCommit({ hub, senderDID: 'mallory', recoverySecret: rs, epoch: 1 })
      await waitFor({
        condition: () => bob.mls.seen() === 1 && carol.mls.seen() === 1,
        description: 'both peers read the poison frame',
      })
      await flush(fastRecovery.deadlineMs)

      expect(bob.mls.seen()).toBe(1)
      expect(bob.mls.commits()).toBe(0)
      expect(bob.mls.epoch()).toBe(1)
      expect(carol.mls.seen()).toBe(1)
      expect(carol.mls.epoch()).toBe(1)

      expect(heals(hub, rs)).toHaveLength(0)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      await waitFor({
        condition: () => bob.mls.epoch() === 2 && carol.mls.epoch() === 2,
        description: 'the honest commit lands behind the poison and applies',
      })
      expect(bob.mls.epoch()).toBe(2)
      expect(carol.mls.epoch()).toBe(2)
      expect(heals(hub, rs)).toHaveLength(0)

      await bob.peer.dispose()
      await carol.peer.dispose()
    })

    test('and still nobody heals when the hub swears each peer sent it themselves', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x44)
      hub.lieAboutSender((message, readerDID) =>
        message.topicID === commitTopic(rs) ? readerDID : message.senderDID,
      )

      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { acceptsCommitter: removed, recovery: fastRecovery },
      })
      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: {
          acceptsCommitter: removed,
          recovery: fastRecovery,
        },
      })
      await flush()

      await publishCommit({ hub, senderDID: 'mallory', recoverySecret: rs, epoch: 1 })
      await waitFor({
        condition: () => bob.mls.lastSender() === 'bob' && carol.mls.lastSender() === 'carol',
        description: 'both peers read the frame the hub mis-attributed to them',
      })
      await flush(fastRecovery.deadlineMs)

      expect(heals(hub, rs)).toHaveLength(0)
      expect(bob.mls.epoch()).toBe(1)
      expect(bob.mls.commits()).toBe(0)
      expect(carol.mls.epoch()).toBe(1)

      expect(bob.mls.lastSender()).toBe('bob')
      expect(carol.mls.lastSender()).toBe('carol')

      await bob.peer.dispose()
      await carol.peer.dispose()
    })

    test('a frame whose bodies nobody can supply is poison, and nobody heals', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x45)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { recovery: fastRecovery },
      })
      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: { recovery: fastRecovery },
      })
      await flush()

      const orphan = memoryEntryID('a body nobody can supply')
      await publishCommit({
        hub,
        senderDID: 'mallory',
        recoverySecret: rs,
        epoch: 1,
        commit: encodeMemoryCommit({ epoch: 1, committerDID: 'mallory', entryIDs: [orphan] }),
      })
      await waitFor({
        condition: () => bob.mls.seen() === 1 && carol.mls.seen() === 1,
        description: 'both peers read the unresolvable frame',
      })
      await flush(fastRecovery.deadlineMs)

      expect(bob.mls.seen()).toBe(1)
      expect(bob.mls.commits()).toBe(0)
      expect(bob.mls.epoch()).toBe(1)
      expect(carol.mls.epoch()).toBe(1)

      expect(heals(hub, rs)).toHaveLength(0)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      await waitFor({
        condition: () => bob.mls.epoch() === 2 && carol.mls.epoch() === 2,
        description: 'the honest commit lands behind the dead frame and applies',
      })
      expect(bob.mls.commits()).toBe(1)
      expect(bob.mls.epoch()).toBe(2)
      expect(carol.mls.epoch()).toBe(2)
      expect(heals(hub, rs)).toHaveLength(0)

      await bob.peer.dispose()
      await carol.peer.dispose()
    })

    test('a commit that can never be applied is read ONCE, and the cursor never walks back over it', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x46)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { acceptsCommitter: removed, recovery: fastRecovery },
      })
      await flush()

      await publishCommit({ hub, senderDID: 'mallory', recoverySecret: rs, epoch: 1 })
      await waitFor({
        condition: () => bob.mls.seen() === 1,
        description: 'bob reads the first poison frame',
      })
      expect(bob.mls.seen()).toBe(1)

      const orphan = memoryEntryID('a body nobody can supply')
      await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: rs,
        epoch: 1,
        commit: encodeMemoryCommit({ epoch: 1, committerDID: 'alice', entryIDs: [orphan] }),
      })
      await waitFor({
        condition: () => bob.mls.seen() === 2,
        description: 'bob reads the second poison frame',
      })
      expect(bob.mls.seen()).toBe(2)
      expect(bob.mls.commits()).toBe(0)
      expect(bob.mls.epoch()).toBe(1)

      const token = 'signed-token: carol is an admin'
      await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: rs,
        epoch: 1,
        entries: [token],
      })
      await waitFor({
        condition: () => bob.mls.seen() === 3,
        description: 'bob reads the honest frame behind the dead ones',
      })

      expect(bob.mls.seen()).toBe(3)
      expect(bob.mls.commits()).toBe(1)
      expect(bob.mls.epoch()).toBe(2)
      expect(bob.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
      expect(heals(hub, rs)).toHaveLength(0)

      await bob.peer.dispose()
    })

    test('a forged epoch claim buys exactly ONE heal per frame, and does not wedge or loop', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x4a)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { members, recovery: fastRecovery },
      })
      await flush()
      const healthy = bob.mls.epoch()

      await publishCommit({
        hub,
        senderDID: 'mallory',
        recoverySecret: rs,
        epoch: 0,
        commit: encodeMemoryCommit({ epoch: healthy + 999, committerDID: 'mallory', entryIDs: [] }),
      })
      await waitFor({
        condition: () => heals(hub, rs).length === 1,
        description: 'the forged epoch claim buys exactly one heal',
      })

      expect(heals(hub, rs)).toHaveLength(1)
      expect(bob.mls.epoch()).toBeLessThan(healthy + 999)

      const before = bob.mls.epoch()
      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: before })
      await waitFor({
        condition: () => bob.mls.epoch() === before + 1,
        description: "the group's next honest commit applies",
      })
      expect(bob.mls.epoch()).toBe(before + 1)
      expect(heals(hub, rs)).toHaveLength(1)

      await bob.peer.dispose()
    })
  })

  describe('a peer that must recover before it can commit', { concurrent: false }, () => {
    test('is told so, and the commit does not happen', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x48)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          epoch: 1,
          recovery: { timeoutMs: 40, getDelayMs: () => 5 },
        },
      })
      await flush(120)
      expect(alice.mls.epoch()).toBe(1)

      await expect(
        alice.peer.commit({
          build: buildLedgerCommit({ member: alice, tokens: ['signed-token: a'] }),
        }),
      ).rejects.toThrow(RecoveryRequiredError)
      expect(hub.published.filter((m) => m.topicID === commitTopic(rs))).toHaveLength(1)
      expect(alice.journal.slot()).toBeNull()

      await alice.peer.dispose()
    })
  })

  describe('a peer the group left behind', { concurrent: false }, () => {
    test('learns it from a later frame, not from the one it could not apply, and heals', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x46)

      const token = 'signed-token: a body bob was never given'
      await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: rs,
        epoch: 1,
        commit: encodeMemoryCommit({
          epoch: 1,
          committerDID: 'alice',
          entryIDs: [memoryEntryID(token)],
        }),
      })
      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 2 })

      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: { epoch: 3, members, recovery: fastRecovery },
      })
      await carol.peer.resync()

      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery: fastRecovery },
      })
      await drainUntil({
        done: () => bob.mls.epoch() === 4 && carol.mls.epoch() === 4,
        description: 'bob heals and the group advances to epoch 4',
      })

      expect(bob.mls.epoch()).toBe(4)
      expect(carol.mls.epoch()).toBe(4)
      expect(heals(hub, rs)).toHaveLength(1)
      expect(bob.mls.seen()).toBe(1)
      expect(bob.mls.commits()).toBe(0)

      await bob.peer.dispose()
      await carol.peer.dispose()
    })

    test('a Welcome joiner reading history it was never part of does not heal on arrival', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x47)

      const daveRole = 'signed-token: dave is a member'
      await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: rs,
        epoch: 0,
        entries: [daveRole],
      })
      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 2 })

      const dave = makeMLSPeer({
        hub,
        localDID: 'dave',
        recoverySecret: rs,
        options: {
          epoch: 1,
          bodies: [daveRole],
          recovery: fastRecovery,
        },
      })
      await waitFor({
        condition: () => dave.mls.epoch() === 3,
        description: 'dave walks the log and rises to epoch 3',
      })

      expect(dave.mls.epoch()).toBe(3)
      expect(dave.mls.commits()).toBe(2)
      expect(heals(hub, rs)).toHaveLength(0)

      await dave.peer.dispose()
    })
  })
})

const cursorMismatches = [
  { source: 'loopback:other', epoch: 1 },
  { source: 'loopback:test', epoch: 9 },
  {
    source: 'loopback:test',
    epoch: 1,
    authority: { audience: 'hub', chainID: 'chain', nodeID: 'node' },
  },
]

test.each([...cursorMismatches, { source: 'loopback:test', epoch: 1, stranded: true as const }])(
  'commit cursor mismatches retain the durable strand',
  async (mismatch) => {
    const hub = new FakeHub()
    const store = createMemoryAppOutbox()
    const journal = createMemoryRecoveryJournal()
    await journal.put({
      publishID: 'old',
      identity: new Uint8Array([1]),
      content: new Uint8Array([2]),
    })
    await journal.markAbandoned({ publishID: 'old', position: '000000000001' })
    await journal.clear('old')
    const abandoned = await journal.abandoned()
    const cursor = { ...mismatch, position: '000000000007' }
    await store.putCommitCursor(cursor)
    const fetches: Array<string | undefined> = []
    const fetch = hub.fetchTopic.bind(hub)
    const secret = new Uint8Array(32).fill(123)
    hub.fetchTopic = async (params) => {
      if (params.topicID === commitTopic(secret)) fetches.push(params.after)
      return fetch(params)
    }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        appOutbox: store,
        recoveryJournal: journal,
        recovery: { getDelayMs: () => 60_000 },
      },
    })
    await bob.peer.resync()
    expect(fetches.length).toBeGreaterThan(0)
    expect(fetches[0]).toBeUndefined()
    const stored = await store.getCommitCursor()
    expect(stored?.stranded).toBe(true)
    expect(stored).toEqual({ ...cursor, stranded: true })
    expect(await journal.abandoned()).toEqual(abandoned)
    await bob.peer.dispose()
    await bob.peer.drained()
  },
)

test.each([false, true])(
  'rejected future epoch coverage cannot prune after ordinary catch-up with blocked writes %s',
  async (blockWrites) => {
    const hub = new FakeHub()
    const store = createMemoryAppOutbox()
    const journal = createMemoryRecoveryJournal()
    await journal.put({
      publishID: 'old',
      identity: new Uint8Array([1]),
      content: new Uint8Array([2]),
    })
    await journal.markAbandoned({ publishID: 'old', position: '000000000010' })
    await journal.clear('old')
    const abandoned = await journal.abandoned()
    const cursor = { source: 'loopback:test', position: '000000000041', epoch: 2 }
    await store.putCommitCursor(cursor)
    const put = store.putCommitCursor.bind(store)
    let writesBlocked = blockWrites
    let attempts = 0
    store.putCommitCursor = async (cursor) => {
      attempts++
      if (writesBlocked) throw new Error('Cursor write did not land')
      await put(cursor)
    }
    const secret = new Uint8Array(32).fill(125)
    const fetches: Array<string | undefined> = []
    const fetch = hub.fetchTopic.bind(hub)
    hub.fetchTopic = async (params) => {
      if (params.topicID === commitTopic(secret)) fetches.push(params.after)
      return fetch(params)
    }
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: {
        epoch: 1,
        appOutbox: store,
        recoveryJournal: journal,
        recovery: { getDelayMs: () => 60_000 },
      },
    })
    try {
      await bob.peer.resync()
      expect(bob.mls.epoch()).toBe(1)
      expect(await journal.abandoned()).toEqual(abandoned)
      const position = await publishCommit({
        hub,
        senderDID: 'alice',
        recoverySecret: secret,
        epoch: 1,
      })
      expect(position.sequenceID).toBe('000000000001')
      await bob.peer.resync()
      if (blockWrites) expect(attempts).toBeGreaterThan(1)
      expect.soft(bob.mls.epoch()).toBe(blockWrites ? 1 : 2)
      expect(await journal.abandoned()).toEqual(abandoned)
      const strandedCursor = {
        source: 'loopback:test',
        position: '000000000041',
        epoch: 2,
        stranded: true,
      }
      expect(await store.getCommitCursor()).toStrictEqual(blockWrites ? cursor : strandedCursor)
      await bob.peer.dispose()
      await bob.peer.drained()
      writesBlocked = false
      fetches.length = 0
      const restarted = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: secret,
        options: {
          restartOf: bob,
          recovery: { getDelayMs: () => 60_000 },
        },
      })
      try {
        await restarted.peer.resync()
        expect(restarted.mls.epoch()).toBe(2)
        expect(await journal.abandoned()).toEqual(abandoned)
        expect(await store.getCommitCursor()).toEqual(strandedCursor)
        expect(fetches.length).toBeGreaterThan(0)
        expect(fetches[0]).toBeUndefined()
      } finally {
        await restarted.peer.dispose()
        await restarted.peer.drained()
      }
    } finally {
      await bob.peer.dispose()
      await bob.peer.drained()
    }
  },
)

test.each(
  cursorMismatches.flatMap((mismatch) => [false, true].map((landed) => ({ mismatch, landed }))),
)('rejected mismatch strand survives later cursor writes: %j', async ({ mismatch, landed }) => {
  const hub = new FakeHub()
  const store = createMemoryAppOutbox()
  const cursor = { ...mismatch, position: '000000000041' }
  await store.putCommitCursor(cursor)
  const put = store.putCommitCursor.bind(store)
  let attempts = 0
  store.putCommitCursor = async (next) => {
    attempts++
    if (attempts === 1) {
      if (landed) await put(next)
      throw new Error('Uncertain cursor write')
    }
    await put(next)
  }
  const secret = new Uint8Array(32).fill(124)
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret: secret,
    options: {
      appOutbox: store,
      acceptsCommitter: (did) => did !== 'mallory',
      recovery: { getDelayMs: () => 60_000 },
    },
  })
  try {
    await bob.peer.resync()
    await publishCommit({ hub, senderDID: 'mallory', recoverySecret: secret, epoch: 1 })
    await bob.peer.resync()
    expect(bob.mls.seen()).toBeGreaterThan(0)
    expect(attempts).toBeGreaterThan(1)
    expect(await store.getCommitCursor()).toEqual({ ...cursor, stranded: true })
  } finally {
    await bob.peer.dispose()
    await bob.peer.drained()
  }
})

test.each([false, true])(
  'journal replay waits for durable stranding before adoption with accepted journal %s',
  async (accepted) => {
    const hub = new FakeHub()
    const store = createMemoryAppOutbox()
    const cursor = { source: 'loopback:test', position: '000000000041', epoch: 2 }
    await store.putCommitCursor(cursor)
    const put = store.putCommitCursor.bind(store)
    let writesBlocked = true
    let attempts = 0
    store.putCommitCursor = async (next) => {
      attempts++
      if (writesBlocked) throw new Error('Cursor write did not land')
      await put(next)
    }
    const commit = encodeMemoryCommit({ epoch: 1, committerDID: 'bob', entryIDs: [] })
    const journal = createMemoryCommitJournal({
      slot: {
        publishID: 'replay',
        commit,
        journal: commit,
        kind: 'ledger',
        bodies: [],
        tokens: [],
        epoch: 1,
        expectedHead: null,
        ...(accepted ? { acceptedAs: '000000000001' } : {}),
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: new Uint8Array(32).fill(126),
      options: {
        epoch: 1,
        appOutbox: store,
        journal,
        recovery: { getDelayMs: () => 60_000 },
      },
    })
    try {
      await bob.peer.resync()
      await expect(bob.peer.replay()).rejects.toThrow('Cursor write did not land')
      expect(attempts).toBeGreaterThan(1)
      expect(bob.mls.epoch()).toBe(1)
      expect(journal.slot()?.publishID).toBe('replay')
      expect(await store.getCommitCursor()).toEqual(cursor)
      writesBlocked = false
      await bob.peer.replay()
      expect(bob.mls.epoch()).toBe(2)
      expect(journal.slot()).toBeNull()
      expect(await store.getCommitCursor()).toEqual({ ...cursor, stranded: true })
    } finally {
      await bob.peer.dispose()
      await bob.peer.drained()
    }
  },
)

test.each(
  ['load', 'write'].flatMap((failure) =>
    [false, true].map((retrySamePeer) => ({ failure, retrySamePeer })),
  ),
)(
  'anchor recovery waits for cursor qualification with $failure failure and same-peer retry $retrySamePeer',
  async ({ failure, retrySamePeer }) => {
    controlRecoveryClock()
    const hub = new FakeHub()
    const secret = new Uint8Array(32).fill(127)
    const options = {
      members: ['alice', 'bob'],
      recovery: { timeoutMs: 60, deadlineMs: 1000, getDelayMs: () => 0 },
    }
    const base = makeMLSPeer({ hub, localDID: 'bob', recoverySecret: secret, options })
    await base.peer.resync()
    await base.peer.dispose()
    await base.peer.drained()
    const anchor = base.anchorStore.stored()
    if (anchor == null) throw new Error('No anchor')
    await base.anchorStore.save({
      anchor,
      proved: null,
      pending: {
        epochBefore: 1,
        epochAfter: 1,
        rosterBefore: options.members,
        forced: true,
        advance: 'interrupted-same-epoch-recovery',
      },
    })
    await base.recoveryJournal.put({
      publishID: 'old',
      identity: new Uint8Array([1]),
      content: new Uint8Array([2]),
    })
    await base.recoveryJournal.markAbandoned({ publishID: 'old', position: '000000000010' })
    await base.recoveryJournal.clear('old')
    const abandoned = await base.recoveryJournal.abandoned()
    const cursor = { source: 'loopback:test', position: '000000000041', epoch: 2 }
    await base.appOutbox.putCommitCursor(cursor)
    const get = base.appOutbox.getCommitCursor.bind(base.appOutbox)
    const put = base.appOutbox.putCommitCursor.bind(base.appOutbox)
    let loadsBlocked = failure === 'load'
    let writesBlocked = true
    let loads = 0
    const writes: Array<Parameters<typeof put>[0]> = []
    base.appOutbox.getCommitCursor = async () => {
      loads++
      if (loadsBlocked) throw new Error('Cursor load unavailable')
      return get()
    }
    base.appOutbox.putCommitCursor = async (next) => {
      writes.push(next)
      if (writesBlocked) throw new Error('Cursor write did not land')
      await put(next)
    }
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: secret, options })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: secret,
      options: { ...options, restartOf: base },
    })
    try {
      await bob.peer.resync()
      expect.soft(loads).toBeGreaterThan(0)
      await expect
        .soft(bob.peer.recover())
        .rejects.toThrow(
          failure === 'load' ? 'Cursor load unavailable' : 'Cursor write did not land',
        )
      expect(alice.mls.epoch()).toBe(2)
      const position = (await bob.recoveryJournal.get())?.position
      if (position == null) throw new Error('No recovery publication')
      expect(position < '000000000010').toBe(true)
      expect(hub.published.filter((message) => message.topicID === commitTopic(secret))).toEqual([
        expect.objectContaining({ sequenceID: position }),
      ])
      expect.soft(bob.mls.epoch()).toBe(1)
      expect(await get()).toStrictEqual(cursor)
      expect(await bob.recoveryJournal.abandoned()).toEqual(abandoned)
      if (failure === 'load') {
        expect.soft(loads).toBeGreaterThan(1)
        expect.soft(writes).toHaveLength(0)
      } else {
        expect.soft(writes.length).toBeGreaterThan(1)
        expect.soft(writes).toEqual(writes.map(() => ({ ...cursor, stranded: true })))
      }
      if (retrySamePeer) {
        loadsBlocked = false
        await expect(bob.peer.replay()).rejects.toThrow('Cursor write did not land')
        expect(bob.mls.epoch()).toBe(1)
        expect(await get()).toStrictEqual(cursor)
        writesBlocked = false
        await bob.peer.replay()
        expect(bob.mls.epoch()).toBe(2)
        expect(await get()).toEqual({ ...cursor, position })
        expect(writes[0]).toEqual({ ...cursor, stranded: true })
        expect(await bob.recoveryJournal.get()).toBeNull()
        expect(await bob.recoveryJournal.abandoned()).toEqual(abandoned)
      }
      await bob.peer.dispose()
      await bob.peer.drained()
      loadsBlocked = false
      writesBlocked = false
      const restarted = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: secret,
        options: { ...options, restartOf: bob },
      })
      try {
        await restarted.peer.resync()
        expect(await restarted.recoveryJournal.abandoned()).toEqual(abandoned)
      } finally {
        await restarted.peer.dispose()
        await restarted.peer.drained()
      }
    } finally {
      await bob.peer.dispose()
      await bob.peer.drained()
      await alice.peer.dispose()
      await alice.peer.drained()
    }
  },
)
