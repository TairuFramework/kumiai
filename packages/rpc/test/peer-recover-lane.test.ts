import type { HubFetchTopicParams, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import { controlRecoveryClock, drainUntil, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { classifyCommit } from '../src/classify.js'
import { RecoveryRequiredError } from '../src/commit.js'
import {
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  type HandshakeKind,
} from '../src/handshake.js'
import { decodeRecoveryReply, encodeRecoveryReply, encodeRecoveryRequest } from '../src/recovery.js'
import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { publishCommit, publishedCommitDigest } from './fixtures/commits.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import {
  createMemoryGroupMLS,
  encodeMemoryCommit,
  type MemoryGroupMLS,
  memoryEntryID,
  memoryLedgerHead,
} from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  makeMLSPeer as createPeer,
  type MakeMLSPeerParams,
  type TestPeer,
} from './fixtures/peer.js'

describe.each(['memory', 'absent'] as const)('recovery journal %s', (journal) => {
  const makeMLSPeer = (params: MakeMLSPeerParams) =>
    createPeer({
      ...params,
      options: { ...params.options, recoveryJournal: journal === 'absent' ? null : undefined },
    })

  const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

  const recovery = { timeoutMs: 120, getDelayMs: () => 5, deadlineMs: 600 }

  const members = ['alice', 'bob', 'carol', 'dave']

  function rejoins(hub: FakeHub, rs: Uint8Array): Array<unknown> {
    return hub.published.filter((m) => m.topicID === commitTopic(rs))
  }

  function recoveryRequests(hub: FakeHub, rs: Uint8Array): Array<unknown> {
    const topic = rendezvousTopic(rs)
    return hub.published.filter((m) => {
      if (m.topicID !== topic) return false
      try {
        return decodeHandshakeFrame(m.payload).kind === HANDSHAKE_KIND.recoveryRequest
      } catch {
        return false
      }
    })
  }

  async function reenactFrom(member: TestPeer, reenact: Array<string>): Promise<void> {
    if (reenact.length > 0)
      await member.peer.commit({ build: buildLedgerCommit({ member, tokens: reenact }) })
  }

  async function wakeLane(hub: FakeHub, rs: Uint8Array): Promise<void> {
    await hub.publish({
      senderDID: 'zoe',
      topicID: commitTopic(rs),
      payload: new Uint8Array([0]),
    })
  }

  describe('a heal re-enacts by ledger membership', { concurrent: false }, () => {
    test('an entry the group already holds is not re-enacted, and a later admin is not reverted', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x51)

      const gap = 'role:carol=admin'
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, bodies: [gap], recovery },
      })

      let dying = true
      const journal = createMemoryCommitJournal({
        onMarkAccepted: () => {
          if (!dying) return
          dying = false
          throw new Error('the process died between the hub answering and the durable write')
        },
      })
      const dead = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, journal, recovery },
      })
      await bob.peer.resync()

      await expect(
        dead.peer.commit({ build: buildLedgerCommit({ member: dead, tokens: ['circle:x=Foo'] }) }),
      ).rejects.toThrow(/the process died/)
      await bob.peer.resync()
      expect(bob.mls.fold().get('circle:x')).toBe('Foo')
      expect(dead.mls.epoch()).toBe(1)
      await dead.peer.dispose()

      await publishCommit({
        hub,
        senderDID: 'zoe',
        recoverySecret: rs,
        epoch: 2,
        commit: encodeMemoryCommit({
          epoch: 2,
          committerDID: 'zoe',
          entryIDs: [memoryEntryID(gap)],
          options: {
            head: memoryLedgerHead([memoryEntryID('circle:x=Foo'), memoryEntryID(gap)]),
          },
        }),
      })
      await bob.peer.resync()
      expect(bob.mls.epoch()).toBe(3)

      await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bar'] }) })
      await bob.peer.resync()
      expect(bob.mls.fold().get('circle:x')).toBe('Bar')

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          restartOf: dead,
          journal,
          members,
          recovery,
        },
      })
      await drainUntil({
        done: () => alice.mls.epoch() === 5 && alice.mls.ledgerIDs().length === 3,
        description: 'Alice ledger catch-up',
      })
      await alice.peer.resync()

      expect(alice.mls.epoch()).toBe(bob.mls.epoch())
      const { reenact = [] } = await alice.peer.replay()
      await reenactFrom(alice, reenact)
      await bob.peer.resync()

      expect(bob.mls.fold().get('circle:x')).toBe('Bar')
      expect(alice.mls.fold().get('circle:x')).toBe('Bar')
      expect(reenact).toEqual([])
      const fooID = memoryEntryID('circle:x=Foo')
      expect(bob.mls.ledgerIDs().filter((id) => id === fooID)).toHaveLength(1)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })

    test('an entry the group does not hold IS re-enacted, and lands in a later commit', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x52)

      const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
      const aliceMLS: MemoryGroupMLS = createMemoryGroupMLS({
        recoverySecret: rs,
        epoch: 1,
        localDID: 'alice',
        members,
        onAdvance: (e) => aliceCrypto.setEpoch(e),
      })
      aliceMLS.adopt(aliceMLS.buildCommit(['circle:x=Alice']))

      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await bob.peer.resync()
      await bob.peer.commit({ build: buildLedgerCommit({ member: bob, tokens: ['circle:x=Bob'] }) })
      await bob.peer.resync()

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          mls: aliceMLS,
          crypto: aliceCrypto,
          members,
          recovery,
        },
      })
      await bob.peer.resync()

      const { advanced, reenact } = await alice.peer.recover()
      await bob.peer.resync()

      expect(advanced).toBe(true)
      expect(reenact).toEqual(['circle:x=Alice'])
      expect(bob.mls.fold().get('circle:x')).toBe('Bob')

      await reenactFrom(alice, reenact)
      await bob.peer.resync()

      expect(bob.mls.fold().get('circle:x')).toBe('Alice')
      expect(alice.mls.fold().get('circle:x')).toBe('Alice')
      expect(bob.mls.ledgerIDs()).toEqual([
        memoryEntryID('circle:x=Bob'),
        memoryEntryID('circle:x=Alice'),
      ])

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('a hub that forked the log', { concurrent: false }, () => {
    const setUpFork = async (
      hub: FakeHub,
      rs: Uint8Array,
    ): Promise<{ winner: string; loser: string; winnerSeq: string; loserSeq: string }> => {
      hub.acceptAtAnyHead()
      const winner = 'role:carol=admin'
      const loser = 'role:bob=admin'
      const { sequenceID: winnerSeq } = await publishCommit({
        hub,
        senderDID: 'xavier',
        recoverySecret: rs,
        epoch: 1,
        entries: [winner],
        expectedHead: null,
      })
      const { sequenceID: loserSeq } = await publishCommit({
        hub,
        senderDID: 'yolanda',
        recoverySecret: rs,
        epoch: 1,
        entries: [loser],
        expectedHead: null,
      })
      expect(winnerSeq < loserSeq).toBe(true)
      hub.hideFrom('carol', loserSeq)
      hub.hideFrom('bob', winnerSeq)
      return { winner, loser, winnerSeq, loserSeq }
    }

    test('the losing branch rejoins the winner, and re-enacts the entries the winner never had', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x58)
      const { winner, loser, winnerSeq } = await setUpFork(hub, rs)

      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await drainUntil({
        done: () => carol.mls.epoch() === 2 && bob.mls.epoch() === 2,
        description: 'each branch applies its commit',
      })

      expect(carol.mls.fold().get('role:carol')).toBe('admin')
      expect(bob.mls.fold().get('role:bob')).toBe('admin')
      expect(bob.mls.fold().get('role:carol')).toBeUndefined()
      expect(recoveryRequests(hub, rs)).toHaveLength(0)

      hub.revealTo('bob', winnerSeq)
      await wakeLane(hub, rs)
      await drainUntil({
        done: () =>
          bob.mls.epoch() === carol.mls.epoch() &&
          carol.mls.leaves().filter((did) => did === 'bob').length === 1 &&
          bob.mls.fold().get('role:carol') === 'admin',
        description: 'bob rejoins the winning branch',
      })

      expect(recoveryRequests(hub, rs)).toHaveLength(1)
      expect(bob.mls.epoch()).toBe(carol.mls.epoch())
      expect(carol.mls.leaves().filter((did) => did === 'bob')).toHaveLength(1)
      expect(bob.mls.fold().get('role:carol')).toBe('admin')

      const { reenact = [] } = await bob.peer.replay()
      expect(reenact).toEqual([loser])
      await reenactFrom(bob, reenact)
      await drainUntil({
        done: () =>
          carol.mls.ledgerIDs().length === 2 && carol.mls.fold().get('role:bob') === 'admin',
        description: 'carol applies the re-enacted entry',
      })

      expect(bob.mls.fold().get('role:bob')).toBe('admin')
      expect(bob.mls.fold().get('role:carol')).toBe('admin')
      expect(carol.mls.fold().get('role:bob')).toBe('admin')
      expect(carol.mls.ledgerIDs()).toEqual([memoryEntryID(winner), memoryEntryID(loser)])

      await bob.peer.dispose()
      await carol.peer.dispose()
    })

    test('the winning branch sees the same fork and does not heal', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x59)
      const { winner, winnerSeq, loserSeq } = await setUpFork(hub, rs)

      const carol = makeMLSPeer({
        hub,
        localDID: 'carol',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await flush(80)
      expect(carol.mls.epoch()).toBe(2)

      hub.revealTo('carol', loserSeq)
      await wakeLane(hub, rs)
      await flush(280)

      expect(recoveryRequests(hub, rs)).toHaveLength(0)
      expect(carol.mls.epoch()).toBe(2)
      expect(carol.mls.commits()).toBe(1)
      expect(carol.mls.ledgerIDs()).toEqual([memoryEntryID(winner)])
      expect(carol.mls.fold().get('role:bob')).toBeUndefined()

      expect(
        classifyCommit({
          header: { epoch: 1, committerDID: 'yolanda' },
          sequenceID: loserSeq,
          commitDigest: publishedCommitDigest(hub, loserSeq),
          state: {
            localDID: 'carol',
            epoch: 2,
            appliedByEpoch: new Map([
              [1, { sequenceID: winnerSeq, digest: publishedCommitDigest(hub, winnerSeq) }],
            ]),
          },
        }),
      ).toEqual({ row: 'fork', appliedSequenceID: winnerSeq, branch: 'winning' })

      await carol.peer.dispose()
    })
  })

  describe('recover() is a compare-and-set loop of its own', { concurrent: false }, () => {
    test('losing the race discards the GroupInfo, not just the commit, and the rejoin still lands', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x53)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 2, members, recovery },
      })
      await bob.peer.resync()

      let raced = false
      const racingHub: LogHub = {
        subscribe: ({ subscriberDID: did, topicID, ...options }) =>
          hub.subscribe({ subscriberDID: did, topicID, ...options }),
        unsubscribe: ({ subscriberDID: did, topicID }) =>
          hub.unsubscribe({ subscriberDID: did, topicID }),
        fetchTopic: (params: HubFetchTopicParams) => hub.fetchTopic(params),
        receive: ({ subscriberDID: did }) => hub.receive({ subscriberDID: did }),
        publish: async (params: HubPublishParams) => {
          if (!raced && params.topicID === commitTopic(rs) && params.retain === 'log') {
            raced = true
            await bob.peer.commit({
              build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin'] }),
            })
            await bob.peer.resync()
          }
          return hub.publish(params)
        },
      }
      const alice = makeMLSPeer({
        hub: racingHub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await bob.peer.resync()

      const { advanced } = await alice.peer.recover()
      await bob.peer.resync()

      expect(advanced).toBe(true)
      expect(recoveryRequests(hub, rs)).toHaveLength(2)
      expect(bob.mls.epoch()).toBe(4)
      expect(alice.mls.epoch()).toBe(4)
      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)
      expect(alice.mls.fold().get('role:carol')).toBe('admin')

      await alice.peer.dispose()
      await bob.peer.dispose()
    })

    test('two peers healing at once both converge, and neither loses its entries', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x54)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 2, members, recovery },
      })

      const strand = (did: string, token: string): TestPeer => {
        const crypto = createFakeCrypto({ epoch: 1, localDID: did })
        const mls = createMemoryGroupMLS({
          recoverySecret: rs,
          epoch: 1,
          localDID: did,
          members,
          onAdvance: (e) => crypto.setEpoch(e),
        })
        mls.adopt(mls.buildCommit([token]))
        return makeMLSPeer({
          hub,
          localDID: did,
          recoverySecret: rs,
          options: { mls, crypto, members, recovery },
        })
      }
      const alice = strand('alice', 'role:alice=admin')
      const dave = strand('dave', 'role:dave=admin')
      await bob.peer.resync()

      const [aliceResult, daveResult] = await Promise.all([
        alice.peer.recover(),
        dave.peer.recover(),
      ])
      await Promise.all([bob.peer.resync(), alice.peer.resync(), dave.peer.resync()])

      expect(aliceResult.advanced).toBe(true)
      expect(daveResult.advanced).toBe(true)
      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)
      expect(bob.mls.leaves().filter((did) => did === 'dave')).toHaveLength(1)
      expect(alice.mls.epoch()).toBe(bob.mls.epoch())
      expect(dave.mls.epoch()).toBe(bob.mls.epoch())

      expect(aliceResult.reenact).toEqual(['role:alice=admin'])
      expect(daveResult.reenact).toEqual(['role:dave=admin'])
      await reenactFrom(alice, aliceResult.reenact)
      await reenactFrom(dave, daveResult.reenact)
      await bob.peer.resync()

      expect(bob.mls.fold().get('role:alice')).toBe('admin')
      expect(bob.mls.fold().get('role:dave')).toBe('admin')

      await alice.peer.dispose()
      await dave.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('the lane is never re-entered', { concurrent: false }, () => {
    test('a heal triggered while commit() is pulling does not deadlock: it unwinds, then heals', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x55)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await bob.peer.resync()

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await expect(
        alice.peer.commit({
          build: buildLedgerCommit({ member: alice, tokens: ['circle:x=Alice'] }),
        }),
      ).rejects.toThrow(RecoveryRequiredError)
      await drainUntil({
        done: () =>
          alice.mls.epoch() === bob.mls.epoch() &&
          bob.mls.leaves().filter((did) => did === 'alice').length === 1,
        description: 'alice heals behind the unwound commit',
      })

      expect(alice.mls.epoch()).toBe(bob.mls.epoch())
      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)

      await alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: ['circle:x=Alice'] }),
      })
      await bob.peer.resync()
      expect(bob.mls.fold().get('circle:x')).toBe('Alice')

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe("a crash in recover()'s own acceptance window", { concurrent: false }, () => {
    test('converges by re-recovery, and the group holds exactly one leaf for the peer', async () => {
      controlRecoveryClock(5)
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x56)

      await publishCommit({ hub, senderDID: 'alice', recoverySecret: rs, epoch: 1 })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await bob.peer.resync()

      const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
      const aliceMLS = createMemoryGroupMLS({
        recoverySecret: rs,
        epoch: 1,
        localDID: 'alice',
        members,
        onAdvance: (e) => aliceCrypto.setEpoch(e),
      })
      aliceMLS.failNextRecoveryAdopt()
      let died = false
      const dead = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          mls: aliceMLS,
          crypto: aliceCrypto,
          members,
          recovery,
          onRecovery: (event) => {
            if (event.phase === 'failed') died = true
          },
        },
      })
      await drainUntil({
        done: () =>
          died &&
          rejoins(hub, rs).length >= 2 &&
          bob.mls.leaves().filter((did) => did === 'alice').length === 1,
        description: 'the orphaned rejoin lands for the group',
      })

      expect(rejoins(hub, rs).length).toBeGreaterThanOrEqual(2)
      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)
      expect(aliceMLS.epoch()).toBe(1)
      await dead.peer.dispose()

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          mls: aliceMLS,
          crypto: aliceCrypto,
          members,
          recovery,
        },
      })
      await drainUntil({
        done: () =>
          alice.mls.epoch() === bob.mls.epoch() &&
          bob.mls.leaves().filter((did) => did === 'alice').length === 1,
        description: 'the restarted peer re-recovers',
      })

      expect(alice.mls.epoch()).toBe(bob.mls.epoch())
      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('a bootstrap that cannot complete is a degraded state, not a heal', {
    concurrent: false,
  }, () => {
    test('recover() never reports advanced with an incomplete ledger, and the roster comes back later', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x57)

      const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
      let lying = true
      const bobMLS = createMemoryGroupMLS({
        recoverySecret: rs,
        epoch: 1,
        localDID: 'bob',
        members,
        serveLedger: (ledger) => (lying ? ledger.slice(0, ledger.length - 1) : ledger),
        onAdvance: (e) => bobCrypto.setEpoch(e),
      })
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: {
          mls: bobMLS,
          crypto: bobCrypto,
          members,
          recovery,
        },
      })
      await flush()
      await bob.peer.commit({
        build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin', 'role:dave=admin'] }),
      })
      await flush()

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      await flush()

      const result = await alice.peer.recover()
      await flush(100)

      expect(bob.mls.leaves().filter((did) => did === 'alice')).toHaveLength(1)
      expect(result).toEqual({ advanced: false, reenact: [] })
      expect(await alice.mls.isLedgerComplete()).toBe(false)
      expect(alice.mls.fold().get('role:carol')).toBeUndefined()

      lying = false
      await alice.peer.replay()
      await flush(100)

      expect(await alice.mls.isLedgerComplete()).toBe(true)
      expect(alice.mls.fold().get('role:carol')).toBe('admin')
      expect(alice.mls.fold().get('role:dave')).toBe('admin')

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  async function starveBootstrap(
    hub: FakeHub,
    rs: Uint8Array,
  ): Promise<{
    aliceMLS: MemoryGroupMLS
    aliceCrypto: FakeCrypto
    bob: TestPeer
  }> {
    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members,
      serveLedger: (ledger) => ledger.slice(0, ledger.length - 1),
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: { mls: bobMLS, crypto: bobCrypto, members, recovery },
    })
    await flush()
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin', 'role:dave=admin'] }),
    })
    await flush()

    const aliceCrypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const aliceMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'alice',
      members,
      onAdvance: (e) => aliceCrypto.setEpoch(e),
    })
    const dead = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        mls: aliceMLS,
        crypto: aliceCrypto,
        members,
        recovery,
      },
    })
    await flush()
    const recovered = await dead.peer.recover()
    await flush(100)
    expect(recovered).toEqual({ advanced: false, reenact: [] })
    expect(await aliceMLS.isLedgerComplete()).toBe(false)
    await dead.peer.dispose()

    return { aliceMLS, aliceCrypto, bob }
  }

  describe('commit() refuses on an incomplete ledger', { concurrent: false }, () => {
    test('nothing is published and the epoch does not advance', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x5a)
      const { aliceMLS, aliceCrypto, bob } = await starveBootstrap(hub, rs)

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          mls: aliceMLS,
          crypto: aliceCrypto,
          members,
          recovery,
        },
      })
      await flush(200)
      expect(await alice.mls.isLedgerComplete()).toBe(false)

      const rejoinedEpoch = alice.mls.epoch()
      const before = hub.published.filter((m) => m.topicID === commitTopic(rs)).length

      const framedAt: Array<number> = []
      await expect(
        alice.peer.commit({
          build: buildLedgerCommit({
            member: alice,
            tokens: ['role:eve=admin'],
            options: { framedAt },
          }),
        }),
      ).rejects.toThrow(RecoveryRequiredError)
      await flush(200)

      expect(hub.published.filter((m) => m.topicID === commitTopic(rs)).length).toBe(before)
      expect(alice.mls.epoch()).toBe(rejoinedEpoch)
      expect(framedAt).toEqual([])
      expect(await alice.mls.isLedgerComplete()).toBe(false)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('replay() on an incomplete ledger', { concurrent: false }, () => {
    test('returns without throwing, publishes nothing, and leaves the peer degraded', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x5b)
      const { aliceMLS, aliceCrypto, bob } = await starveBootstrap(hub, rs)

      const alice = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret: rs,
        options: {
          mls: aliceMLS,
          crypto: aliceCrypto,
          members,
          recovery,
        },
      })
      await flush(200)
      expect(await alice.mls.isLedgerComplete()).toBe(false)
      const before = hub.published.filter((m) => m.topicID === commitTopic(rs)).length

      const result = await alice.peer.replay()
      await flush(200)

      expect(result).toEqual({})
      expect(await alice.mls.isLedgerComplete()).toBe(false)
      expect(hub.published.filter((m) => m.topicID === commitTopic(rs)).length).toBe(before)

      await alice.peer.dispose()
      await bob.peer.dispose()
    })
  })

  describe('the storm-collapse suppression set is bounded', { concurrent: false }, () => {
    test('a flood of distinct-id replies evicts stale suppressions, and a re-delivered request is answered again', async () => {
      const hub = new FakeHub()
      const rs = new Uint8Array(32).fill(0x60)
      const bob = makeMLSPeer({
        hub,
        localDID: 'bob',
        recoverySecret: rs,
        options: { epoch: 1, members, recovery },
      })
      const requester = createMemoryGroupMLS({
        recoverySecret: rs,
        epoch: 1,
        localDID: 'alice',
        members,
      })
      await flush()

      const rendezvous = rendezvousTopic(rs)
      const inject = (kind: HandshakeKind, payload: Uint8Array): Promise<{ sequenceID: string }> =>
        hub.publish({
          senderDID: 'zoe',
          topicID: rendezvous,
          payload: encodeHandshakeFrame({ kind, payload }),
        })
      const bobRepliesTo = (requestID: string): number =>
        hub.published.filter((m) => {
          if (m.topicID !== rendezvous || m.senderDID !== 'bob') return false
          try {
            const frame = decodeHandshakeFrame(m.payload)
            return (
              frame.kind === HANDSHAKE_KIND.recoveryReply &&
              decodeRecoveryReply(frame.payload).requestID === requestID
            )
          } catch {
            return false
          }
        }).length

      await inject(
        HANDSHAKE_KIND.recoveryReply,
        encodeRecoveryReply({ requestID: 'R', groupInfo: new Uint8Array([1]) }),
      )
      await flush()
      const req1 = await requester.createRecoveryRequest({ requestID: 'R' })
      await inject(
        HANDSHAKE_KIND.recoveryRequest,
        encodeRecoveryRequest({ requestID: 'R', request: req1 }),
      )
      await flush(60)
      expect(bobRepliesTo('R')).toBe(0)

      for (let i = 0; i <= 1024; i++) {
        await inject(
          HANDSHAKE_KIND.recoveryReply,
          encodeRecoveryReply({ requestID: `flood-${i}`, groupInfo: new Uint8Array([1]) }),
        )
      }
      await flush(300)

      const req2 = await requester.createRecoveryRequest({ requestID: 'R' })
      await inject(
        HANDSHAKE_KIND.recoveryRequest,
        encodeRecoveryRequest({ requestID: 'R', request: req2 }),
      )
      await flush(60)
      expect(bobRepliesTo('R')).toBe(1)

      await bob.peer.dispose()
    })
  })
})
