import type { HubFetchTopicParams, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { type JournalEntry, JournalEpochError, type LostCommit } from '../src/commit.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createMemoryCommitJournal, type MemoryCommitJournal } from './fixtures/journal.js'
import { memoryEntryID } from './fixtures/memory-group-mls.js'
import {
  adoptJournalledBlob,
  buildInviteCommit,
  buildLedgerCommit,
  buildRemoveCommit,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

function faultyHub(hub: FakeHub, shouldFail: (params: HubPublishParams) => boolean): LogHub {
  return {
    publish: async (params: HubPublishParams) => {
      if (shouldFail(params)) throw new Error('the hub went away')
      return hub.publish(params)
    },
    subscribe: ({ subscriberDID: did, topicID, ...options }) =>
      hub.subscribe({ subscriberDID: did, topicID, ...options }),
    unsubscribe: ({ subscriberDID: did, topicID }) =>
      hub.unsubscribe({ subscriberDID: did, topicID }),
    receive: ({ subscriberDID: did }) => hub.receive({ subscriberDID: did }),
    fetchTopic: (params: HubFetchTopicParams) => hub.fetchTopic(params),
  }
}

function commitFrames(hub: FakeHub, recoverySecret: Uint8Array) {
  return hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))
}

async function journalledButNeverPublished(
  member: TestPeer,
  entry: Pick<JournalEntry, 'expectedHead' | 'kind' | 'bodies' | 'tokens'> &
    Partial<Pick<JournalEntry, 'journal'>>,
): Promise<MemoryCommitJournal> {
  const commit = member.mls.buildCommit(entry.bodies)
  return createMemoryCommitJournal({
    slot: {
      publishID: 'publish-that-never-landed',
      expectedHead: entry.expectedHead,
      epoch: member.mls.epoch(),
      commit,
      tokens: entry.tokens,
      bodies: entry.bodies,
      kind: entry.kind,
      journal: entry.journal ?? commit,
    },
  })
}

describe('restart replay closes the crash window', () => {
  test.each([true, false])(
    'replay retains exact journalled transition bytes after chain publication is refused (optional bytes: %s)',
    async (withOptionalBytes) => {
      const hub = new FakeHub()
      const recoverySecret = new Uint8Array(32).fill(0x41)
      const { sequenceID: expectedHead } = await publishCommit({
        hub,
        senderDID: 'zoe',
        recoverySecret,
        epoch: 1,
      })
      const seed = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret,
        options: { epoch: 2 },
      })
      await seed.peer.dispose()
      const baseJournal = await journalledButNeverPublished(seed, {
        expectedHead,
        kind: 'ledger',
        tokens: [],
        bodies: [],
      })
      const baseEntry = await baseJournal.get()
      if (baseEntry == null) throw new Error('missing journal entry')
      const entry = {
        ...baseEntry,
        transition: {
          rotation: new Uint8Array([0, 128, 255, 1]),
          handover: withOptionalBytes ? new Uint8Array([255, 0, 129]) : null,
          delegation: withOptionalBytes ? new Uint8Array([128, 1, 0, 255]) : null,
        },
      }
      const journal = createMemoryCommitJournal({ slot: entry })
      const publishes: Array<HubPublishParams> = []
      const alice = makeMLSPeer({
        hub: faultyHub(hub, (params) => {
          if (params.publishID != null) publishes.push(params)
          return false
        }),
        localDID: 'alice',
        recoverySecret,
        options: { restartOf: seed, journal },
      })
      try {
        await expect(alice.peer.replay()).rejects.toThrow(
          'This double does not support chain publishes',
        )
        expect(publishes.length).toBeGreaterThan(0)
        for (const published of publishes) {
          expect(published).toMatchObject({
            publishID: 'publish-that-never-landed',
            expectedHead,
            transition: {
              rotation: new Uint8Array([0, 128, 255, 1]),
              handover: withOptionalBytes ? new Uint8Array([255, 0, 129]) : null,
              delegation: withOptionalBytes ? new Uint8Array([128, 1, 0, 255]) : null,
            },
          })
          expect(published).not.toHaveProperty('proof')
        }
        expect(journal.slot()).toEqual(entry)
        expect(alice.mls.epoch()).toBe(2)
      } finally {
        await alice.peer.dispose()
      }
    },
  )

  test('regression guard: replay of an entry without transition publishes no chain fields', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x42)
    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [],
    })
    await seed.peer.dispose()
    const publishes: Array<HubPublishParams> = []
    const alice = makeMLSPeer({
      hub: faultyHub(hub, (params) => {
        if (params.publishID != null) publishes.push(params)
        return false
      }),
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: seed, journal },
    })
    try {
      expect(await alice.peer.replay()).toEqual({})
      expect(publishes).toHaveLength(1)
      expect(publishes[0]).toMatchObject({
        publishID: 'publish-that-never-landed',
        expectedHead: null,
      })
      expect(publishes[0]).not.toHaveProperty('transition')
      expect(publishes[0]).not.toHaveProperty('proof')
      expect(journal.slot()).toBeNull()
    } finally {
      await alice.peer.dispose()
    }
  })

  test('accepted, then the process died before it recorded the outcome: the peer adopts and is whole', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x31)
    const journal = createMemoryCommitJournal()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
    await flush()

    const token = 'signed-token: carol is an admin'
    const build = buildLedgerCommit({ member: alice, tokens: [token] })
    await expect(
      alice.peer.commit({
        build: async () => {
          const pending = await build()
          return {
            ...pending,
            onAccepted: async () => {
              throw new Error('the process died here')
            },
          }
        },
      }),
    ).rejects.toThrow('the process died here')
    await alice.peer.dispose()

    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(alice.mls.epoch()).toBe(1)
    expect(journal.slot()).not.toBeNull()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: alice,
        journal,
      },
    })
    const result = await restarted.peer.replay()

    expect(result).toEqual({})
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(journal.slot()).toBeNull()

    await restarted.peer.dispose()
  })

  test('a peer whose group is past its first epoch settles its journalled commit at startup, with the host calling nothing', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x3a)
    let dying = true
    const journal = createMemoryCommitJournal({
      onMarkAccepted: () => {
        if (!dying) return
        dying = false
        throw new Error('the process died here')
      },
    })
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 3, journal },
    })
    await flush()

    const token = 'signed-token: carol is an admin'
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) }),
    ).rejects.toThrow('the process died here')
    await alice.peer.dispose()
    expect(journal.slot()?.acceptedAs).toBeUndefined()
    expect(alice.mls.epoch()).toBe(3)

    const restarted = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: alice,
        journal,
      },
    })
    await flush()

    expect(restarted.mls.epoch()).toBe(4)
    expect(restarted.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(journal.slot()).toBeNull()
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)

    await restarted.peer.dispose()
  })

  test('the commit is applied exactly once across the restart — never once by replay and again by the pull', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x32)
    const journal = createMemoryCommitJournal()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
    await flush()

    const token = 'signed-token: carol is an admin'
    const build = buildLedgerCommit({ member: alice, tokens: [token] })
    await expect(
      alice.peer.commit({
        build: async () => ({
          ...(await build()),
          onAccepted: async () => {
            throw new Error('the process died here')
          },
        }),
      }),
    ).rejects.toThrow()
    await alice.peer.dispose()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: alice,
        journal,
      },
    })
    await restarted.peer.replay()
    await flush()

    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(restarted.mls.commits()).toBe(0)

    await restarted.peer.dispose()
  })

  test('never accepted, and nobody else committed: the replay wins the compare-and-set and lands', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x33)
    const token = 'signed-token: carol is an admin'

    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [token],
    })
    await seed.peer.dispose()

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
      },
    })
    const result = await alice.peer.replay()

    expect(result).toEqual({})
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('never accepted, and someone else won: a ledger commit hands back its tokens', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x34)
    const token = 'signed-token: carol is an admin'

    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const blob = new TextEncoder().encode('{"requestID":"req-promote-carol"}')
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [token],
      journal: blob,
    })
    await seed.peer.dispose()

    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
      },
    })
    const result = await alice.peer.replay()

    expect(result.lost).toEqual({ kind: 'ledger', tokens: [token], journal: blob })
    expect(journal.slot()).toBeNull()
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(alice.mls.ledgerIDs()).toEqual([])

    await alice.peer.dispose()
  })

  test('never accepted, and someone else won: an invite hands back a failure notice, and no tokens', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x35)

    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const blob = new TextEncoder().encode('{"requestID":"req-invite-carol"}')
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'invite',
      tokens: [],
      bodies: [],
      journal: blob,
    })
    await seed.peer.dispose()
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
      },
    })
    const result = await alice.peer.replay()

    expect(result.lost).toEqual({ kind: 'invite', journal: blob })
    expect(alice.welcomes).toEqual([])
    expect(journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('never accepted, and someone else won: a renewal hands back its journal and no tokens', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x36)
    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const blob = new TextEncoder().encode('{"requestID":"req-renew-alice"}')
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'renew',
      tokens: [],
      bodies: ['signed-token: controller log'],
      journal: blob,
    })
    await seed.peer.dispose()
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: seed, journal },
    })
    const result = await alice.peer.replay()

    expect(result).toEqual({ lost: { kind: 'renew', journal: blob } })
    expect(journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('a remove that lands evicts the member', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x3a)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { members: ['alice', 'mallory'] },
    })
    await flush()

    await alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'mallory' }) })

    expect(alice.mls.leaves()).not.toContain('mallory')
    expect(alice.journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('a remove that never landed is surfaced, and the member is STILL IN THE GROUP', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x36)

    const seed = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { members: ['alice', 'mallory'] },
    })
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'remove',
      tokens: [],
      bodies: [],
    })
    await seed.peer.dispose()
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
        adoptJournalled: (blob) => {
          adoptJournalledBlob(seed.mls, blob)
          seed.mls.evict('mallory')
        },
      },
    })
    const { lost } = await alice.peer.replay()

    expect(lost).toEqual({ kind: 'remove', journal: expect.any(Uint8Array) })
    expect(alice.mls.leaves()).toContain('mallory')
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('the obvious host handler answers a loss by committing — and does not deadlock', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x37)
    const token = 'signed-token: carol is an admin'

    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [token],
    })
    await seed.peer.dispose()
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
      },
    })

    const startup = async (): Promise<LostCommit | undefined> => {
      const { lost } = await alice.peer.replay()
      if (lost?.kind === 'ledger' && lost.refused !== true) {
        await alice.peer.commit({
          build: buildLedgerCommit({ member: alice, tokens: lost.tokens }),
        })
      }
      return lost
    }

    const lost = await Promise.race([
      startup(),
      new Promise<never>((_, reject) =>
        setTimeout(
          () => reject(new Error('the lane deadlocked: commit() never took the mutex')),
          2000,
        ),
      ),
    ])
    await flush()

    expect(lost).toEqual({ kind: 'ledger', tokens: [token], journal: expect.any(Uint8Array) })
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(alice.mls.epoch()).toBe(3)
    expect(journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('an unknown publish outcome keeps the slot: the peer asks the store again', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x38)
    const token = 'signed-token: carol is an admin'

    let failing = true
    const alice = makeMLSPeer({
      hub: faultyHub(hub, (params) => failing && params.publishID != null),
      localDID: 'alice',
      recoverySecret,
    })
    await flush()

    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) }),
    ).rejects.toThrow('the hub went away')
    expect(alice.journal.slot()).not.toBeNull()
    expect(commitFrames(hub, recoverySecret)).toHaveLength(0)

    failing = false
    expect(await alice.peer.replay()).toEqual({})
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(alice.journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('replay is idempotent: running it twice adopts once and delivers a Welcome once', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x39)
    const journal = createMemoryCommitJournal()
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
    await flush()

    const build = buildInviteCommit({ member: alice, inviteeDID: 'dave' })
    await expect(
      alice.peer.commit({
        build: async () => {
          const pending = await build()
          return {
            ...pending,
            onAccepted: async () => {
              await pending.onAccepted()
              throw new Error('the process died after the Welcome went out')
            },
          }
        },
      }),
    ).rejects.toThrow()
    expect(alice.welcomes).toEqual(['dave'])
    expect(alice.mls.epoch()).toBe(2)
    expect(journal.slot()?.epoch).toBe(1)
    expect(journal.slot()?.acceptedAs).toBeDefined()

    const restarted = makeMLSPeer({
      hub: faultyHub(hub, () => true),
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: alice, journal },
    })
    expect(await restarted.peer.replay()).toEqual({})
    expect(await restarted.peer.replay()).toEqual({})

    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.welcomes).toEqual(['dave'])
    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(journal.slot()).toBeNull()

    await restarted.peer.dispose()
    await alice.peer.dispose()
  })

  test('the process died between the hub accepting the commit and the journal recording it', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x3a)
    let dead = true
    const journal = createMemoryCommitJournal({
      onMarkAccepted: () => {
        if (dead) throw new Error('the process died here')
      },
    })
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
    await flush()

    const token = 'signed-token: carol is an admin'
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) }),
    ).rejects.toThrow('the process died here')
    await alice.peer.dispose()

    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(journal.slot()?.acceptedAs).toBeUndefined()
    expect(alice.mls.epoch()).toBe(1)

    dead = false
    const restarted = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: alice,
        journal,
      },
    })
    expect(await restarted.peer.replay()).toEqual({})

    expect(commitFrames(hub, recoverySecret)).toHaveLength(1)
    expect(restarted.mls.epoch()).toBe(2)
    expect(restarted.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(restarted.mls.commits()).toBe(0)
    expect(journal.slot()).toBeNull()

    await restarted.peer.dispose()
  })

  test('an unaccepted entry behind the installed epoch settles lost without publication', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x3b)
    const poison = 'signed-token: carol is an admin'

    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const journal = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [poison],
    })
    const slot = journal.slot() as JournalEntry
    seed.mls.adopt(seed.mls.buildCommit([]))
    await seed.peer.dispose()
    expect(slot.epoch).toBe(1)
    expect(seed.mls.epoch()).toBe(2)

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: seed,
        journal,
      },
    })

    expect(await alice.peer.replay()).toEqual({
      lost: { kind: 'ledger', tokens: [poison], journal: slot.journal },
    })
    expect(commitFrames(hub, recoverySecret)).toHaveLength(0)
    expect(journal.slot()).toBeNull()
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.mls.ledgerIDs()).toEqual([])

    await alice.peer.dispose()
  })

  test('an installed epoch below the journal epoch still refuses replay', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x3c)
    const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await seed.peer.dispose()
    const original = await journalledButNeverPublished(seed, {
      expectedHead: null,
      kind: 'ledger',
      tokens: [],
      bodies: [],
    })
    const entry = await original.get()
    if (entry == null) throw new Error('Missing journal')
    const journal = createMemoryCommitJournal({ slot: { ...entry, epoch: entry.epoch + 1 } })
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { restartOf: seed, journal },
    })
    try {
      await expect(alice.peer.replay()).rejects.toThrow(JournalEpochError)
      expect(journal.slot()).toEqual({ ...entry, epoch: entry.epoch + 1 })
      expect(alice.mls.epoch()).toBe(entry.epoch)
      expect(commitFrames(hub, recoverySecret)).toHaveLength(0)
    } finally {
      await alice.peer.dispose()
    }
  })
})
