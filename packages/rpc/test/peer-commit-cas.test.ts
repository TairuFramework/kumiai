import { HeadMismatchError } from '@kumiai/hub-protocol'
import type { HubFetchTopicParams, HubPublishParams, LogHub } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { CommitDeadlineError } from '../src/commit.js'
import { createGroupPeer } from '../src/peer.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import {
  createMemoryGroupMLS,
  decodeMemoryCommit,
  memoryEntryID,
} from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  buildInviteCommit,
  buildLedgerCommit,
  chat,
  makeMLSPeer,
  type Protocols,
} from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

function gatedHub(
  hub: FakeHub,
  onPublish?: (params: HubPublishParams) => Promise<void> | void,
): LogHub {
  return {
    publish: async (params: HubPublishParams) => {
      await onPublish?.(params)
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

describe('the commit loop converges, serializes and journals', () => {
  test.each([false, true])(
    'a commit rejected with HeadMismatch is discarded before the retry builds again (throwing discard: %s)',
    async (throwOnDiscard) => {
      const hub = new FakeHub()
      let publishes = 0
      const trace: Array<string> = []
      const journal = createMemoryCommitJournal({ trace })
      const alice = makeMLSPeer({
        hub: gatedHub(hub, (params) => {
          if (params.publishID != null && ++publishes === 1) throw new HeadMismatchError()
        }),
        localDID: 'alice',
        recoverySecret: new Uint8Array(32).fill(0x31),
        options: { journal },
      })
      const build = buildLedgerCommit({ member: alice, tokens: [] })
      let builds = 0
      try {
        await alice.peer.commit({
          build: async () => {
            const attempt = ++builds
            trace.push(`build:${attempt}`)
            return {
              ...(await build()),
              onDiscarded: () => {
                trace.push(`discard:${attempt}`)
                if (throwOnDiscard) throw new Error('host discard failed')
              },
            }
          },
        })
        expect(trace.filter((step) => /^(build|discard):/.test(step))).toEqual([
          'build:1',
          'discard:1',
          'build:2',
        ])
        expect(journal.slot()).toBeNull()
        expect(journal.putWhileOccupied()).toBe(0)
        expect(trace.indexOf('discard:1')).toBeGreaterThan(
          trace.findIndex((step) => step.startsWith('journal.clear:')),
        )
      } finally {
        await alice.peer.dispose()
      }
      expect(trace.filter((step) => step.startsWith('discard:'))).toEqual(['discard:1'])
    },
  )

  test('a build head mismatch rebuilds before journalling', async () => {
    const hub = new FakeHub()
    const journal = createMemoryCommitJournal()
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: new Uint8Array(32).fill(0x35),
      options: { journal },
    })
    const build = buildLedgerCommit({ member: alice, tokens: [] })
    let attempts = 0
    try {
      await alice.peer.commit({
        build: async () => {
          if (++attempts === 1) throw new HeadMismatchError()
          return await build()
        },
      })
      expect(attempts).toBe(2)
      expect(journal.slot()).toBeNull()
      expect(commitFrames(hub, new Uint8Array(32).fill(0x35))).toHaveLength(1)
    } finally {
      await alice.peer.dispose()
    }
  })

  test.each(['publish', 'build'] as const)(
    'a throwing discard callback allows full teardown during %s',
    async (stage) => {
      const hub = new FakeHub()
      const paused = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      let transportClosed = false
      const transport = gatedHub(hub, async (params) => {
        if (stage !== 'publish' || params.publishID == null) return
        paused.resolve()
        await release.promise
      })
      const alice = makeMLSPeer({
        hub: {
          ...transport,
          receive: (params) => {
            const subscription = transport.receive(params)
            const iterator = subscription[Symbol.asyncIterator]()
            return {
              ...subscription,
              [Symbol.asyncIterator]: () => ({
                next: () => iterator.next(),
                return: async () => {
                  if (iterator.return == null) throw new Error('Transport cannot close')
                  const result = await iterator.return()
                  transportClosed = true
                  return result
                },
              }),
            }
          },
        },
        localDID: 'alice',
        recoverySecret: new Uint8Array(32).fill(0x34),
      })
      const build = buildLedgerCommit({ member: alice, tokens: [] })
      let discarded = 0
      const committing = alice.peer
        .commit({
          build: async () => {
            const pending = await build()
            if (stage === 'build') {
              paused.resolve()
              await release.promise
            }
            return {
              ...pending,
              onDiscarded: () => {
                discarded++
                throw new Error('host discard failed')
              },
            }
          },
        })
        .catch((error: unknown) => error)
      await paused.promise
      const disposing = Promise.resolve().then(() => alice.peer.dispose())
      const disposed = disposing.then(
        () => undefined,
        (error: unknown) => error,
      )
      await disposed
      release.resolve()
      expect(await disposed).toBeUndefined()
      expect(transportClosed).toBe(true)
      await expect(alice.peer.drained()).resolves.toBeUndefined()
      expect(await committing).toMatchObject({ name: 'PeerDisposedError' })
      expect(discarded).toBe(1)
      await expect(alice.peer.dispose()).resolves.toBeUndefined()
    },
  )

  test('drained waits for an asynchronous discard returned after disposal', async () => {
    const hub = new FakeHub()
    const building = Promise.withResolvers<void>()
    const releaseBuild = Promise.withResolvers<void>()
    const discarding = Promise.withResolvers<void>()
    const releaseDiscard = Promise.withResolvers<void>()
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: new Uint8Array(32).fill(0x36),
    })
    const build = buildLedgerCommit({ member: alice, tokens: [] })
    const committing = alice.peer
      .commit({
        build: async () => {
          const pending = await build()
          building.resolve()
          await releaseBuild.promise
          return {
            ...pending,
            onDiscarded: async () => {
              discarding.resolve()
              await releaseDiscard.promise
              throw new Error('asynchronous discard failed')
            },
          }
        },
      })
      .catch((error: unknown) => error)
    try {
      await building.promise
      await alice.peer.dispose()
      releaseBuild.resolve()
      await discarding.promise
      let drained = false
      const draining = alice.peer.drained().then(() => {
        drained = true
      })
      await committing
      await Promise.resolve()
      await Promise.resolve()
      expect(drained).toBe(false)
      releaseDiscard.resolve()
      await draining
      expect(drained).toBe(true)
    } finally {
      releaseBuild.resolve()
      releaseDiscard.resolve()
      await committing
      await alice.peer.dispose()
    }
  })

  test.each(['deadline', 'dispose'] as const)(
    'a throwing discard callback preserves abandonment during %s',
    async (exit) => {
      const hub = new FakeHub()
      const publishing = Promise.withResolvers<void>()
      const release = Promise.withResolvers<void>()
      const alice = makeMLSPeer({
        hub: gatedHub(hub, async (params) => {
          if (params.publishID == null) return
          if (exit === 'deadline') throw new HeadMismatchError()
          publishing.resolve()
          await release.promise
        }),
        localDID: 'alice',
        recoverySecret: new Uint8Array(32).fill(0x32),
        options: { commitDeadlineMs: 0 },
      })
      const build = buildLedgerCommit({ member: alice, tokens: [] })
      let discarded = 0
      const committing = alice.peer.commit({
        build: async () => ({
          ...(await build()),
          onDiscarded: () => {
            discarded++
            throw new Error('host discard failed')
          },
        }),
      })
      const rejected = expect(committing).rejects.toThrow(
        exit === 'deadline' ? CommitDeadlineError : 'Peer is disposed',
      )
      if (exit === 'dispose') {
        await publishing.promise
        const disposing = alice.peer.dispose()
        const discardedAtDispose = discarded
        release.resolve()
        await disposing
        await rejected
        expect(discardedAtDispose).toBe(1)
      }
      await rejected
      expect(discarded).toBe(1)
      await alice.peer.dispose()
      expect(discarded).toBe(1)
    },
  )

  test.each(['framing', 'journal', 'publish', 'acceptance'] as const)(
    'a throwing discard callback preserves the failure during %s',
    async (stage) => {
      const hub = new FakeHub()
      const failure = new Error(`failed ${stage}`)
      const journal = createMemoryCommitJournal()
      const alice = makeMLSPeer({
        hub: gatedHub(hub, (params) => {
          if (params.publishID != null && stage === 'publish') throw failure
        }),
        localDID: 'alice',
        recoverySecret: new Uint8Array(32).fill(0x33),
        options: {
          journal: {
            ...journal,
            put: async (entry) => {
              if (stage === 'journal') throw failure
              await journal.put(entry)
            },
            markAccepted: async (params) => {
              if (stage === 'acceptance') throw failure
              await journal.markAccepted(params)
            },
          },
        },
      })
      const build = buildLedgerCommit({ member: alice, tokens: [] })
      let discarded = 0
      try {
        await expect(
          alice.peer.commit({
            build: async () => {
              const pending = await build()
              return {
                ...pending,
                get bodies() {
                  if (stage === 'framing') throw failure
                  return pending.bodies
                },
                onDiscarded: () => {
                  discarded++
                  throw new Error('host discard failed')
                },
              }
            },
          }),
        ).rejects.toThrow(failure)
        expect(discarded).toBe(1)
        expect(journal.slot() != null).toBe(stage === 'publish' || stage === 'acceptance')
      } finally {
        await alice.peer.dispose()
      }
      expect(discarded).toBe(1)
    },
  )

  test('two admins commit at the same epoch: one wins, the loser rebases, and BOTH land', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x21)

    let bobPublishes = 0
    let releaseBob: (() => void) | undefined
    const aliceLanded = new Promise<void>((resolve) => {
      releaseBob = resolve
    })
    let bobBuilt: (() => void) | undefined
    const bobHasBuilt = new Promise<void>((resolve) => {
      bobBuilt = resolve
    })

    const alice = makeMLSPeer({
      hub: gatedHub(hub, async (params) => {
        if (params.publishID != null) await bobHasBuilt
      }),
      localDID: 'alice',
      recoverySecret,
    })
    const bob = makeMLSPeer({
      hub: gatedHub(hub, async (params) => {
        if (params.publishID == null) return
        bobPublishes += 1
        if (bobPublishes === 1) await aliceLanded
      }),
      localDID: 'bob',
      recoverySecret,
    })
    await flush()

    const aliceToken = 'signed-token: carol is an admin'
    const bobToken = 'signed-token: dave is an admin'
    const bobFramedAt: Array<number> = []

    const aliceCommit = alice.peer.commit({
      build: buildLedgerCommit({ member: alice, tokens: [aliceToken] }),
    })
    const bobCommit = bob.peer.commit({
      build: buildLedgerCommit({
        member: bob,
        tokens: [bobToken],
        options: {
          framedAt: bobFramedAt,
          onBuild: () => {
            bobBuilt?.()
          },
        },
      }),
    })
    void aliceCommit.then(() => releaseBob?.())
    const [, bobResult] = await Promise.all([aliceCommit, bobCommit])
    await flush()

    expect(bobResult.lost).toBeUndefined()

    expect(bobFramedAt).toEqual([1, 2])
    expect(bob.journal.puts()).toBe(2)

    expect(commitFrames(hub, recoverySecret)).toHaveLength(2)
    expect(alice.journal.slot()).toBeNull()
    expect(bob.journal.slot()).toBeNull()

    const ledger = [memoryEntryID(aliceToken), memoryEntryID(bobToken)]
    expect(alice.mls.ledgerIDs()).toEqual(ledger)
    expect(bob.mls.ledgerIDs()).toEqual(ledger)
    expect(alice.mls.epoch()).toBe(3)
    expect(bob.mls.epoch()).toBe(3)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test.each(['refused', 'history', 'poison'])(
    'a retry after a %s CAS winner lands with a fresh handshake generation',
    async (winner) => {
      const hub = new FakeHub()
      const recoverySecret = new Uint8Array(32).fill(0x2a)
      let publishes = 0
      const alice = makeMLSPeer({
        hub: gatedHub(hub, async (params) => {
          if (params.publishID == null) return
          if (++publishes === 1) {
            await publishCommit({
              hub,
              senderDID: 'zoe',
              recoverySecret,
              epoch: winner === 'history' ? 0 : 1,
              ...(winner === 'poison' ? { commit: new Uint8Array() } : {}),
            })
          }
        }),
        localDID: 'alice',
        recoverySecret,
        options: { acceptsCommitter: (did) => did !== 'zoe' },
      })
      const attempts: Array<{ epoch: number; generation: number | undefined }> = []
      const build = buildLedgerCommit({ member: alice, tokens: [] })
      try {
        await expect(
          alice.peer.commit({
            build: async () => {
              const pending = await build()
              const framed = decodeMemoryCommit(pending.commit)
              if (framed == null) throw new Error('missing commit')
              attempts.push({ epoch: framed.epoch, generation: framed.handshakeGeneration })
              return pending
            },
          }),
        ).resolves.toEqual({})
        expect(attempts.map((attempt) => attempt.epoch)).toEqual([1, 1])
        expect(attempts[1]?.generation).toBeGreaterThan(attempts[0]?.generation ?? -1)
        expect(publishes).toBe(2)
        expect(alice.mls.epoch()).toBe(2)
        expect(alice.journal.slot()).toBeNull()
      } finally {
        await alice.peer.dispose()
      }
    },
  )

  test('a recreated handle reserves a higher handshake generation after a lost CAS', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x2b)
    let savedGeneration = 0
    const makeHandle = () =>
      createMemoryGroupMLS({
        epoch: 1,
        localDID: 'alice',
        recoverySecret,
        handshakeGeneration: savedGeneration,
        persistHandshakeGeneration: (generation) => {
          savedGeneration = generation
        },
      })
    const alice = makeMLSPeer({
      hub: gatedHub(hub, async (params) => {
        if (params.publishID != null) {
          await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 0 })
        }
      }),
      localDID: 'alice',
      recoverySecret,
      options: { mls: makeHandle(), commitDeadlineMs: 0 },
    })
    const attempts: Array<number | undefined> = []
    const first = buildLedgerCommit({ member: alice, tokens: [] })
    await expect(
      alice.peer.commit({
        build: async () => {
          const pending = await first()
          attempts.push(decodeMemoryCommit(pending.commit)?.handshakeGeneration)
          return pending
        },
      }),
    ).rejects.toThrow(CommitDeadlineError)
    await alice.peer.dispose()
    const bob = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        restartOf: alice,
        mls: makeHandle(),
      },
    })
    const retry = buildLedgerCommit({ member: bob, tokens: [] })
    try {
      await bob.peer.commit({
        build: async () => {
          const pending = await retry()
          attempts.push(decodeMemoryCommit(pending.commit)?.handshakeGeneration)
          return pending
        },
      })
      expect(attempts).toHaveLength(2)
      expect(attempts[1]).toBeGreaterThan(attempts[0] ?? -1)
      expect(bob.mls.epoch()).toBe(2)
    } finally {
      await bob.peer.dispose()
    }
  })

  test('two commits on ONE device serialize: neither builds against a superseded handle', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x22)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await flush()

    const first = 'signed-token: carol is an admin'
    const second = 'signed-token: dave is an admin'
    const framedAt: Array<number> = []

    await Promise.all([
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [first], options: { framedAt } }),
      }),
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [second], options: { framedAt } }),
      }),
    ])
    await flush()

    expect(framedAt).toEqual([1, 2])
    expect(alice.journal.puts()).toBe(2)
    expect(alice.journal.putWhileOccupied()).toBe(0)

    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(first), memoryEntryID(second)])
    expect(alice.mls.epoch()).toBe(3)
    expect(commitFrames(hub, recoverySecret)).toHaveLength(2)

    await alice.peer.dispose()
  })

  test('the journal is written before the publish, and cleared after it — on both outcomes', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x23)
    const trace: Array<string> = []
    const journal = createMemoryCommitJournal({ trace })

    let seenPublishes = 0
    const hubView = gatedHub(hub, async (params) => {
      if (params.publishID == null) return
      seenPublishes += 1
      if (seenPublishes === 1) {
        await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })
      }
      trace.push('hub.publish')
    })
    const alice = makeMLSPeer({
      hub: hubView,
      localDID: 'alice',
      recoverySecret,
      options: { journal },
    })
    await flush()

    const token = 'signed-token: carol is an admin'
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) })

    expect(trace.map((step) => step.split(':')[0])).toEqual([
      'journal.put',
      'hub.publish',
      'journal.clear',
      'journal.put',
      'hub.publish',
      'journal.markAccepted',
      'journal.clear',
    ])
    expect(journal.slot()).toBeNull()
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])

    await alice.peer.dispose()
  })

  test('losing several compare-and-sets in a row is not an error path', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x24)

    let attempts = 0
    const hubView = gatedHub(hub, async (params) => {
      if (params.publishID == null) return
      attempts += 1
      if (attempts <= 5) {
        await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: attempts })
      }
    })
    const alice = makeMLSPeer({ hub: hubView, localDID: 'alice', recoverySecret })
    await flush()

    const token = 'signed-token: carol is an admin'
    const framedAt: Array<number> = []
    await expect(
      alice.peer.commit({
        build: buildLedgerCommit({ member: alice, tokens: [token], options: { framedAt } }),
      }),
    ).resolves.toEqual({})
    await flush()

    expect(framedAt).toEqual([1, 2, 3, 4, 5, 6])
    expect(alice.journal.puts()).toBe(6)
    expect(alice.journal.slot()).toBeNull()
    expect(alice.mls.epoch()).toBe(7)
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])

    await alice.peer.dispose()
  })

  test('the retry bound is a deadline, not an attempt count', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x25)

    let attempts = 0
    const hubView = gatedHub(hub, async (params) => {
      if (params.publishID == null) return
      attempts += 1
      await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: attempts })
    })
    const alice = makeMLSPeer({
      hub: hubView,
      localDID: 'alice',
      recoverySecret,
      options: { commitDeadlineMs: 0 },
    })
    await flush()

    const framedAt: Array<number> = []
    await expect(
      alice.peer.commit({
        build: buildLedgerCommit({
          member: alice,
          tokens: ['signed-token: carol is an admin'],
          options: { framedAt },
        }),
      }),
    ).rejects.toThrow(CommitDeadlineError)

    expect(framedAt).toEqual([1])
    expect(alice.journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test("an invite's Welcome is delivered by onAccepted, and by nothing else", async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x26)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    await flush()

    await alice.peer.commit({ build: buildInviteCommit({ member: alice, inviteeDID: 'dave' }) })
    await flush()

    expect(alice.welcomes).toEqual(['dave'])
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('a mailbox frame on the commit topic does not wedge the lane', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x27)
    const topicID = commitTopic(recoverySecret)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { commitDeadlineMs: 0 },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { commitDeadlineMs: 0 },
    })
    await flush()

    await hub.publish({
      senderDID: 'mallory',
      topicID,
      payload: fromUTF('not a commit'),
      retain: 'mailbox',
    })
    await flush()

    const token = 'signed-token: carol is an admin'
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) }),
    ).resolves.toEqual({})
    await flush()

    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.journal.slot()).toBeNull()
    expect(hub.head(topicID)).not.toBeNull()
    expect(bob.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(bob.mls.epoch()).toBe(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a member whose commit log has been swept still commits: the anchor is the head', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x29)
    const topicID = commitTopic(recoverySecret)

    const zoe = await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: 1 })
    hub.trim(topicID, '999999999999')
    expect(hub.head(topicID)).toBe(zoe.sequenceID)

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 2, commitDeadlineMs: 0 },
    })
    await flush()

    const token = 'signed-token: carol is an admin'
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [token] }) }),
    ).resolves.toEqual({})
    await flush()

    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
    expect(alice.mls.epoch()).toBe(3)
    expect(hub.head(topicID)).not.toBe(zoe.sequenceID)
    expect(alice.journal.slot()).toBeNull()

    await alice.peer.dispose()
  })

  test('a peer with no MLS port has no group to commit to, and says so', async () => {
    const hub = new FakeHub()
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
      localDID: 'bob',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })
    await expect(peer.commit({ build: async () => ({}) as never })).rejects.toThrow(/no MLS port/)
    await expect(peer.replay()).resolves.toEqual({})
    await peer.dispose()
  })

  test('an MLS port cannot be wired without a journal', () => {
    const hub = new FakeHub()
    const mls = createMemoryGroupMLS({ recoverySecret: new Uint8Array(32).fill(0x28) })
    const wire = (): void => {
      // @ts-expect-error an MLS port arrives with its journal, or it does not arrive
      createGroupPeer<Protocols>({
        logSource: 'loopback:test',
        appOutbox: createMemoryAppOutbox(),
        appOutboxLimit: 128,
        hub,
        crypto: createFakeCrypto({ epoch: 1, localDID: 'bob' }),
        mls,
        localDID: 'bob',
        protocols: { chat },
        handlers: { chat: {} } as never,
      })
    }
    expect(wire).toBeTypeOf('function')
  })
})
