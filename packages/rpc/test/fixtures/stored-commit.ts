import type { HubPublishParams } from '@kumiai/hub-tunnel'
import { FakeHub, type FakeHubOptions } from '@kumiai/rpc-testing'
import { onTestFinished, vi } from 'vitest'

import type { CommitKind, CommitReadmission, JournalEntry } from '../../src/commit.js'
import { commitTopic } from '../../src/topic.js'
import { createMemoryCommitJournal } from './journal.js'
import { buildLedgerCommit, type MakeMLSPeerOptions, makeMLSPeer, type TestPeer } from './peer.js'

export const storedToken = 'signed-token: carol is an admin'

export type StoredCommitOptions = {
  replay?: boolean
  kind?: CommitKind
  hub?: FakeHubOptions
  isAccepted?: boolean
  isFirst?: boolean
}

export async function storeCommit({
  replay,
  kind = 'ledger',
  hub: hubOptions,
  isAccepted = false,
  isFirst = false,
}: StoredCommitOptions = {}) {
  const hub = new FakeHub(hubOptions)
  const recoverySecret = new Uint8Array(32).fill(0x5a)
  const peers: Array<TestPeer> = []
  onTestFinished(async () => {
    await Promise.all(peers.map(({ peer }) => peer.dispose()))
  })
  const asked: Array<string> = []
  let decide: (entry: JournalEntry) => Promise<CommitReadmission> = async () => 'admitted'
  const journal = createMemoryCommitJournal({
    readmit: async (entry) => {
      asked.push(entry.publishID)
      return decide(entry)
    },
  })
  const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
  peers.push(seed)
  let latest = seed
  if (!isFirst) await seed.peer.commit({ build: buildLedgerCommit({ member: seed, tokens: [] }) })
  const publish = hub.publish.bind(hub)
  const interrupted: Array<HubPublishParams> = []
  const failing = vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (params.publishID == null) return publish(params)
    interrupted.push(params)
    if (isAccepted) await publish(params)
    throw new Error('No answer from the hub')
  })
  const build = buildLedgerCommit({ member: seed, tokens: [storedToken] })
  const outcome = await seed.peer
    .commit({ build: async () => ({ ...(await build()), kind, replay }) })
    .catch((error: unknown) => error)
  if (!(outcome instanceof Error)) throw new Error('The commit was not interrupted')
  await seed.peer.dispose()
  failing.mockRestore()
  const entry = journal.slot()
  if (entry == null) throw new Error('Missing stored commit')
  const publications: Array<HubPublishParams> = []
  vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (params.publishID === entry.publishID) publications.push(params)
    return publish(params)
  })
  return {
    hub,
    recoverySecret,
    journal,
    entry,
    asked,
    publications,
    original: interrupted[0],
    arrive: () => publish(interrupted[0] as HubPublishParams),
    commits: () => hub.published.filter(({ topicID }) => topicID === commitTopic(recoverySecret)),
    decide: (next: typeof decide) => {
      decide = next
    },
    restart: (options: MakeMLSPeerOptions = {}): TestPeer => {
      const device = makeMLSPeer({
        hub,
        localDID: 'alice',
        recoverySecret,
        options: { restartOf: latest, journal, ...options },
      })
      latest = device
      peers.push(device)
      return device
    },
    join: (localDID: string, options: MakeMLSPeerOptions = {}): TestPeer => {
      const device = makeMLSPeer({ hub, localDID, recoverySecret, options })
      peers.push(device)
      return device
    },
  }
}
