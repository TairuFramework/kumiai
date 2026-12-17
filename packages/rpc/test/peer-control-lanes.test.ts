import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import {
  createGroupPeer,
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
} from '../src/peer.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic, rendezvousTopic } from '../src/topic.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import {
  adoptJournalledBlob,
  buildLedgerCommit,
  chat,
  makeMLSPeer,
  type Protocols,
} from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

describe('control lane lifecycle', () => {
  test('commit and rendezvous are subscribed once at init, and survive resync and dispose', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x33)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({
      recoverySecret,
      epoch: 1,
      localDID: 'alice',
      members: ['alice', 'carol'],
      onAdvance: (e) => crypto.setEpoch(e),
    })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub,
      crypto,
      mls,
      journal: createMemoryCommitJournal(),
      recoveryJournal: createMemoryRecoveryJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async (blob) => {
        adoptJournalledBlob(mls, blob)
      },
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })
    await flush()

    const commits = commitTopic(recoverySecret)
    const rendezvous = rendezvousTopic(recoverySecret)
    expect(commits).not.toBe(rendezvous)
    const chatTopic = (epoch: number): string =>
      protocolTopic({
        secret: fakeEpochSecret({ epoch, label: APP_TOPIC_LABEL }),
        epoch,
        protocol: 'chat',
      })
    expect(hub.subscriberCount(commits)).toBe(1)
    expect(hub.subscriberCount(rendezvous)).toBe(1)
    expect(hub.subscriberCount(chatTopic(1))).toBe(1)

    await peer.resync()
    await flush()

    expect(hub.subscriberCount(commits)).toBe(1)
    expect(hub.subscriberCount(rendezvous)).toBe(1)
    expect(hub.subscriberCount(chatTopic(1))).toBe(1)

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()

    expect(hub.subscriberCount(commits)).toBe(1)
    expect(hub.subscriberCount(rendezvous)).toBe(1)
    expect(hub.subscriberCount(chatTopic(2))).toBe(1)
    expect(hub.subscriberCount(chatTopic(1))).toBe(1)

    await peer.dispose()
    await flush()
    expect(hub.subscriberCount(commits)).toBe(1)
    expect(hub.subscriberCount(rendezvous)).toBe(1)
    expect(hub.subscriberCount(chatTopic(1))).toBe(1)
    expect(hub.subscriberCount(chatTopic(2))).toBe(1)
  })

  test('the commit topic is subscribed with the log retention window', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x34)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({ recoverySecret })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub,
      crypto,
      mls,
      journal: createMemoryCommitJournal(),
      recoveryJournal: createMemoryRecoveryJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async (blob) => {
        adoptJournalledBlob(mls, blob)
      },
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
      commitLogRetentionSeconds: 1234,
    })
    await flush()

    expect(hub.requestedRetention(commitTopic(recoverySecret))).toBe(1234)
    expect(hub.requestedRetention(rendezvousTopic(recoverySecret))).toBeUndefined()

    await peer.dispose()
  })

  test('an app topic is subscribed with the app-log window, and it defaults to the commit window', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x35)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({ recoverySecret })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub,
      crypto,
      mls,
      journal: createMemoryCommitJournal(),
      recoveryJournal: createMemoryRecoveryJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async (blob) => {
        adoptJournalledBlob(mls, blob)
      },
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })
    await flush()

    expect(
      hub.requestedRetention(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
          epoch: 1,
          protocol: 'chat',
        }),
      ),
    ).toBe(DEFAULT_APP_LOG_RETENTION_SECONDS)
    expect(hub.requestedRetention(commitTopic(recoverySecret))).toBe(
      DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
    )

    await peer.dispose()
  })

  test('a host may move the app window off the commit window, one dial each', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x36)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({ recoverySecret })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub,
      crypto,
      mls,
      journal: createMemoryCommitJournal(),
      recoveryJournal: createMemoryRecoveryJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async (blob) => {
        adoptJournalledBlob(mls, blob)
      },
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
      appLogRetentionSeconds: 4321,
    })
    await flush()

    expect(
      hub.requestedRetention(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
          epoch: 1,
          protocol: 'chat',
        }),
      ),
    ).toBe(4321)
    expect(hub.requestedRetention(commitTopic(recoverySecret))).toBe(
      DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
    )

    await peer.dispose()
  })

  test('the topic a rotation lands on carries the window on its listener-less subscribe', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x37)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const mls = createMemoryGroupMLS({
      recoverySecret,
      epoch: 1,
      localDID: 'alice',
      members: ['alice', 'carol'],
      onAdvance: (e) => crypto.setEpoch(e),
    })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      appOutbox: createMemoryAppOutbox(),
      appOutboxLimit: 128,
      hub,
      crypto,
      mls,
      journal: createMemoryCommitJournal(),
      recoveryJournal: createMemoryRecoveryJournal(),
      anchorStore: createMemoryAnchorStore(),
      appCursorStore: createMemoryAppCursorStore(),
      adoptJournalled: async (blob) => {
        adoptJournalledBlob(mls, blob)
      },
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
      appLogRetentionSeconds: 4321,
    })
    await flush()

    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()

    expect(
      hub.subscriberCount(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 2, label: APP_TOPIC_LABEL }),
          epoch: 2,
          protocol: 'chat',
        }),
      ),
    ).toBe(1)
    expect(
      hub.requestedRetention(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 2, label: APP_TOPIC_LABEL }),
          epoch: 2,
          protocol: 'chat',
        }),
      ),
    ).toBe(4321)

    await peer.dispose()
  })

  test('no control subscriptions when mls is omitted', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x33)
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto,
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })
    await flush()

    expect(hub.subscriberCount(commitTopic(recoverySecret))).toBe(0)
    expect(hub.subscriberCount(rendezvousTopic(recoverySecret))).toBe(0)
    await peer.dispose()
  })

  test('a peer with no commit lane still asks for the app window when it builds the lane', async () => {
    const hub = new FakeHub()
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto,
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
      appLogRetentionSeconds: 4321,
    })
    await flush()

    expect(
      hub.requestedRetention(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
          epoch: 1,
          protocol: 'chat',
        }),
      ),
    ).toBe(4321)
    await peer.dispose()
  })

  test('a Commit advances and resyncs every receiver', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x44)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    const carol = makeMLSPeer({ hub, localDID: 'carol', recoverySecret })
    await flush()

    const { secret } = await bob.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 1, protocol: 'chat' }))).toBe(2)

    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(carol.mls.epoch()).toBe(2)
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 1, protocol: 'chat' }))).toBe(2)
    expect(
      hub.subscriberCount(
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 2, label: APP_TOPIC_LABEL }),
          epoch: 2,
          protocol: 'chat',
        }),
      ),
    ).toBe(0)

    await bob.peer.dispose()
    await carol.peer.dispose()
  })

  test('a no-op Commit does not resync', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x44)
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    await flush()

    const { secret } = await bob.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      commit: new Uint8Array(),
    })
    await flush()

    expect(bob.mls.epoch()).toBe(1)
    expect(bob.mls.commits()).toBe(0)
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 1, protocol: 'chat' }))).toBe(1)

    await bob.peer.dispose()
  })

  test('an accepted commit appends to the log and resyncs the sender', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x55)
    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret })
    const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
    await flush()

    const { secret } = await alice.crypto.exportSecret({ label: APP_TOPIC_LABEL })
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 1, protocol: 'chat' }))).toBe(2)

    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 1, protocol: 'chat' }))).toBe(2)
    expect(hub.subscriberCount(protocolTopic({ secret, epoch: 2, protocol: 'chat' }))).toBe(0)
    const committed = hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))
    expect(committed).toHaveLength(1)
    expect(hub.head(commitTopic(recoverySecret))).toBe(committed[0]?.sequenceID)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a peer without an MLS port has no commit lane to replay', async () => {
    const hub = new FakeHub()
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto,
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })
    await flush()
    await expect(peer.replay()).resolves.toEqual({})
    await peer.dispose()
  })
})
