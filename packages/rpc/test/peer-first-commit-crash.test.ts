import type {
  HubFetchTopicParams,
  HubFetchTopicResult,
  HubPublishParams,
  LogHub,
} from '@kumiai/hub-tunnel'
import { describe, expect, test } from 'vitest'

import { commitTopic, rendezvousTopic } from '../src/topic.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { memoryEntryID } from './fixtures/memory-group-mls.js'
import {
  adoptJournalledBlob,
  buildInviteCommit,
  buildLedgerCommit,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

function recordingHub(hub: FakeHub, topicID: string, pulled: Array<string>): LogHub {
  return {
    publish: (params: HubPublishParams) => hub.publish(params),
    subscribe: ({ subscriberDID: did, topicID: topic, ...options }) =>
      hub.subscribe({ subscriberDID: did, topicID: topic, ...options }),
    unsubscribe: ({ subscriberDID: did, topicID: topic }) =>
      hub.unsubscribe({ subscriberDID: did, topicID: topic }),
    receive: ({ subscriberDID: did }) => hub.receive({ subscriberDID: did }),
    fetchTopic: async (params: HubFetchTopicParams): Promise<HubFetchTopicResult> => {
      const result = await hub.fetchTopic(params)
      if (params.topicID === topicID) {
        for (const message of result.messages) pulled.push(message.sequenceID)
      }
      return result
    },
  }
}

function commitFrames(hub: FakeHub, recoverySecret: Uint8Array) {
  return hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))
}

function rendezvousFrames(hub: FakeHub, recoverySecret: Uint8Array) {
  return hub.published.filter((m) => m.topicID === rendezvousTopic(recoverySecret))
}

function sweepCommitLog(hub: FakeHub, recoverySecret: Uint8Array): void {
  const topicID = commitTopic(recoverySecret)
  const head = hub.head(topicID)
  if (head == null) return
  hub.trim(topicID, String(Number(head) + 1).padStart(head.length, '0'))
}

async function crashBeforeTheAcceptanceWasRecorded(
  hub: LogHub,
  recoverySecret: Uint8Array,
): Promise<TestPeer> {
  let dying = true
  const journal = createMemoryCommitJournal({
    onMarkAccepted: () => {
      if (!dying) return
      dying = false
      throw new Error('the process died here')
    },
  })
  const alice = makeMLSPeer(hub, 'alice', recoverySecret, { journal })
  await flush()

  await expect(alice.peer.commit({ build: buildInviteCommit(alice, 'dave') })).rejects.toThrow(
    'the process died here',
  )
  await alice.peer.dispose()
  return alice
}

async function crashBeforeTheHostAdopted(
  hub: LogHub,
  recoverySecret: Uint8Array,
): Promise<TestPeer> {
  const alice = makeMLSPeer(hub, 'alice', recoverySecret)
  await flush()

  const build = buildInviteCommit(alice, 'dave')
  await expect(
    alice.peer.commit({
      build: async () => ({
        ...(await build()),
        onAccepted: async () => {
          throw new Error('the process died here')
        },
      }),
    }),
  ).rejects.toThrow('the process died here')
  await alice.peer.dispose()
  return alice
}

function restart(hub: LogHub, recoverySecret: Uint8Array, seed: TestPeer): TestPeer {
  return makeMLSPeer(hub, 'alice', recoverySecret, {
    restartOf: seed,
    adoptJournalled: (blob) => {
      adoptJournalledBlob(seed.mls, blob)
      seed.welcomes.push('dave')
    },
    recovery: { timeoutMs: 100, deadlineMs: 300 },
  })
}

async function expectRecoveredFromTheJournalAlone(
  hub: FakeHub,
  recoverySecret: Uint8Array,
  restarted: TestPeer,
): Promise<void> {
  expect(rendezvousFrames(hub, recoverySecret)).toHaveLength(0)
  expect(restarted.welcomes).toEqual(['dave'])
  expect(restarted.mls.epoch()).toBe(2)
  expect(restarted.journal.slot()).toBeNull()
  expect(commitFrames(hub, recoverySecret)).toHaveLength(1)

  const token = 'signed-token: dave is an admin'
  expect(await restarted.peer.commit({ build: buildLedgerCommit(restarted, [token]) })).toEqual({})
  expect(restarted.mls.epoch()).toBe(3)
  expect(restarted.mls.ledgerIDs()).toEqual([memoryEntryID(token)])
  expect(commitFrames(hub, recoverySecret)).toHaveLength(2)
  expect(rendezvousFrames(hub, recoverySecret)).toHaveLength(0)
}

describe('the group of one survives the crash on its first commit', () => {
  test('the hub took the commit and the process died before the acceptance was recorded: the journal republishes, and nobody is asked', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x41)
    const commits = commitTopic(recoverySecret)

    const seed = await crashBeforeTheAcceptanceWasRecorded(hub, recoverySecret)
    expect(seed.journal.slot()?.acceptedAs).toBeUndefined()
    expect(seed.mls.epoch()).toBe(1)
    expect(seed.welcomes).toEqual([])

    const log = await hub.fetchTopic({ subscriberDID: 'alice', topicID: commits })
    expect(log.messages).toHaveLength(1)

    const pulled: Array<string> = []
    const restarted = restart(recordingHub(hub, commits, pulled), recoverySecret, seed)
    await flush()

    expect(pulled).toEqual([])
    await expectRecoveredFromTheJournalAlone(hub, recoverySecret, restarted)

    await restarted.peer.dispose()
  })

  test('the log is trimmed before the restart: replay still returns the original sequenceID, and the peer still adopts', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x42)
    const commits = commitTopic(recoverySecret)

    const seed = await crashBeforeTheAcceptanceWasRecorded(hub, recoverySecret)
    expect(seed.journal.slot()?.acceptedAs).toBeUndefined()

    sweepCommitLog(hub, recoverySecret)
    const log = await hub.fetchTopic({ subscriberDID: 'alice', topicID: commits })
    expect(log.messages).toEqual([])
    expect(log.oldest).toBeNull()
    expect(log.head).not.toBeNull()

    const pulled: Array<string> = []
    const restarted = restart(recordingHub(hub, commits, pulled), recoverySecret, seed)
    await flush()

    expect(pulled).toEqual([])
    await expectRecoveredFromTheJournalAlone(hub, recoverySecret, restarted)

    await restarted.peer.dispose()
  })

  test('the acceptance was recorded and the process died before the host adopted: the peer adopts from the slot, and touches no network', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x43)
    const commits = commitTopic(recoverySecret)

    const seed = await crashBeforeTheHostAdopted(hub, recoverySecret)
    expect(seed.journal.slot()?.acceptedAs).toBeDefined()
    expect(seed.mls.epoch()).toBe(1)
    expect(seed.welcomes).toEqual([])

    const log = await hub.fetchTopic({ subscriberDID: 'alice', topicID: commits })
    expect(log.messages).toHaveLength(1)

    const pulled: Array<string> = []
    const restarted = restart(recordingHub(hub, commits, pulled), recoverySecret, seed)
    await flush()

    expect(pulled).toEqual([])
    await expectRecoveredFromTheJournalAlone(hub, recoverySecret, restarted)

    await restarted.peer.dispose()
  })

  test('the acceptance was recorded and the log is trimmed: the slot alone is enough, and the trim changes nothing', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x44)
    const commits = commitTopic(recoverySecret)

    const seed = await crashBeforeTheHostAdopted(hub, recoverySecret)
    expect(seed.journal.slot()?.acceptedAs).toBeDefined()

    sweepCommitLog(hub, recoverySecret)
    const log = await hub.fetchTopic({ subscriberDID: 'alice', topicID: commits })
    expect(log.messages).toEqual([])
    expect(log.oldest).toBeNull()

    const pulled: Array<string> = []
    const restarted = restart(recordingHub(hub, commits, pulled), recoverySecret, seed)
    await flush()

    expect(pulled).toEqual([])
    await expectRecoveredFromTheJournalAlone(hub, recoverySecret, restarted)

    await restarted.peer.dispose()
  })
})
