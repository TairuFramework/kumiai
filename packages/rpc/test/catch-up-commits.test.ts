import { FakeHub } from '@kumiai/rpc-testing'
import { expect, onTestFinished, test, vi } from 'vitest'

import { encodeCommitFrame } from '../src/commit-frame.js'
import { HubActivationError, PeerDisposedError } from '../src/errors.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND, HANDSHAKE_MAGIC } from '../src/handshake.js'
import { createGroupPeer, type StrandObservation } from '../src/peer.js'
import { commitTopic } from '../src/topic.js'
import { createAnchoredApplyFixture, disposeAnchoredApply } from './fixtures/anchored-apply.js'
import { type PublishCommitParams, publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import {
  createMemoryGroupMLS,
  encodeMemoryCommit,
  memoryEntryID,
  memoryLedgerHead,
} from './fixtures/memory-group-mls.js'
import {
  buildLedgerCommit,
  buildRemoveCommit,
  type MakeMLSPeerOptions,
  makeMLSPeer,
  type TestPeer,
} from './fixtures/peer.js'
import { startUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

const recoverySecret = new Uint8Array(32).fill(0x5c)
const commits = commitTopic(recoverySecret)
const members = ['alice', 'bob', 'carol']
const recovery = { timeoutMs: 20, deadlineMs: 60, getDelayMs: () => 0 }

type MemberParams = { hub: FakeHub; did?: string; options?: MakeMLSPeerOptions }

function member({ hub, did = 'alice', options = {} }: MemberParams): TestPeer {
  const created = makeMLSPeer({
    hub,
    localDID: did,
    recoverySecret,
    options: { members, recovery, ...options },
  })
  onTestFinished(() => created.peer.dispose())
  return created
}

type PublishParams = Partial<PublishCommitParams> & { hub: FakeHub; epoch: number }

const publish = (params: PublishParams) =>
  publishCommit({ senderDID: 'carol', recoverySecret, ...params })

async function publishUnseen(params: PublishParams): Promise<string> {
  const next = String(params.hub.published.length + 1).padStart(12, '0')
  params.hub.hideFrom('alice', next)
  const { sequenceID } = await publish(params)
  expect(sequenceID).toBe(next)
  return sequenceID
}

const missingEntries = (epoch: number, removes: Array<string> = []) =>
  encodeMemoryCommit({
    epoch,
    committerDID: 'carol',
    entryIDs: [memoryEntryID('role:carol=admin')],
    options: { removes },
  })

test('applies the changes made while this peer was away, then reports current', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const unseen = [
    await publishUnseen({ hub, epoch: 1, entries: ['role:carol=admin'] }),
    await publishUnseen({ hub, epoch: 2, removes: ['bob'] }),
  ]
  expect(alice.mls.leaves()).toEqual(['alice', 'bob', 'carol'])
  for (const position of unseen) hub.revealTo('alice', position)

  const result = await alice.peer.catchUpCommits()
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
  expect(alice.mls.fold().get('role:carol')).toBe('admin')
  expect(result).toBe('current')
})

test('reads every page of a long log before it reports current', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const unseen: Array<string> = []
  for (let epoch = 1; epoch <= 130; epoch++) unseen.push(await publishUnseen({ hub, epoch }))
  unseen.push(await publishUnseen({ hub, epoch: 131, removes: ['bob'] }))
  for (const position of unseen) hub.revealTo('alice', position)

  const result = await alice.peer.catchUpCommits()
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
  expect(result).toBe('current')
})

test('is not current below a head that an earlier page named, until a later read agrees', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const positions: Array<string> = []
  for (let epoch = 1; epoch <= 100; epoch++) positions.push(await publishUnseen({ hub, epoch }))
  const removal = await publishUnseen({ hub, epoch: 101, removes: ['bob'] })
  for (const position of positions) hub.revealTo('alice', position)
  const fetchTopic = hub.fetchTopic.bind(hub)
  const heads: Array<string | null> = []
  const reads = vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
    const page = await fetchTopic(params)
    if (params.topicID !== commits) return page
    const answer = heads.length === 0 ? { ...page, head: removal } : page
    heads.push(answer.head)
    return answer
  })

  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(heads).toEqual([removal, positions.at(-1)])
  expect(alice.mls.epoch()).toBe(101)
  reads.mockRestore()

  hub.revealTo('alice', removal)
  expect(await alice.peer.catchUpCommits()).toBe('current')
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
})

test('is current at a lower head that the next call finds alone', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const position = await publishUnseen({ hub, epoch: 1 })
  hub.revealTo('alice', position)
  const fetchTopic = hub.fetchTopic.bind(hub)
  let read = false
  const reads = vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params) => {
    const page = await fetchTopic(params)
    if (params.topicID !== commits || read) return page
    read = true
    return { ...page, head: '000000000900' }
  })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  reads.mockRestore()
  expect((await alice.appOutbox.getCommitCursor())?.position).toBe(position)
  expect(await alice.peer.catchUpCommits()).toBe('current')
})

test('is current for an empty log and for a log it has already applied', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  expect(await alice.peer.catchUpCommits()).toBe('current')
  await publish({ hub, epoch: 1, removes: ['bob'] })
  await vi.waitFor(() => expect(alice.mls.epoch()).toBe(2))
  expect(await alice.peer.catchUpCommits()).toBe('current')
  await alice.peer.dispose()
  const restarted = member({ hub, options: { restartOf: alice } })
  expect(await restarted.peer.catchUpCommits()).toBe('current')
  expect(restarted.mls.leaves()).toEqual(['alice', 'carol'])
})

test('is current after a commit that the rules of the group refuse', async () => {
  const hub = new FakeHub()
  const alice = member({ hub, options: { acceptsCommitter: (did) => did !== 'carol' } })
  await alice.peer.resync()
  hub.revealTo('alice', await publishUnseen({ hub, epoch: 1, removes: ['bob'] }))
  expect(await alice.peer.catchUpCommits()).toBe('current')
  expect(alice.mls.seen()).toBe(1)
  expect(alice.mls.leaves()).toEqual(['alice', 'bob', 'carol'])
})

test('finishes its own journalled commit before it reports current', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const send = hub.publish.bind(hub)
  const publication = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('hub is down'))
  await expect(
    alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'bob' }) }),
  ).rejects.toThrow('hub is down')
  expect(alice.journal.slot()).not.toBeNull()
  publication.mockImplementation(send)

  const result = await alice.peer.catchUpCommits()
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
  expect(alice.journal.slot()).toBeNull()
  expect(result).toBe('current')
})

test('tries again by itself after its own journalled commit could not be finished', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const publication = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('hub is down'))
  await expect(
    alice.peer.commit({ build: buildRemoveCommit({ member: alice, victimDID: 'bob' }) }),
  ).rejects.toThrow('hub is down')
  await expect(alice.peer.catchUpCommits()).rejects.toThrow('hub is down')
  publication.mockRestore()

  await vi.waitFor(() => expect(alice.journal.slot()).toBeNull(), { timeout: 4000 })
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
})

test('reports stranded for a hub that names a head it does not serve', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const position = await publishUnseen({ hub, epoch: 1, removes: ['bob'] })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  hub.revealTo('alice', position)
  expect(await alice.peer.catchUpCommits()).toBe('current')
})

test.each(['earlier', 'catching up'] as const)(
  'reports stranded for a peer that skipped a change it could not apply (skipped %s)',
  async (when) => {
    const hub = new FakeHub()
    const observations: Array<StrandObservation> = []
    const onStrand = (observation: StrandObservation) => {
      observations.push(observation)
    }
    const alice = member({ hub, options: { onStrand } })
    await alice.peer.resync()
    if (when === 'earlier') {
      const { sequenceID } = await publish({ hub, epoch: 1, commit: missingEntries(1) })
      await vi.waitFor(async () =>
        expect((await alice.appOutbox.getCommitCursor())?.position).toBe(sequenceID),
      )
    } else hub.revealTo('alice', await publishUnseen({ hub, epoch: 1, commit: missingEntries(1) }))
    expect(await alice.peer.catchUpCommits()).toBe('stranded')
    expect(await alice.peer.catchUpCommits()).toBe('stranded')
    expect(alice.mls.seen()).toBe(1)
    expect(observations).toEqual([])

    await alice.peer.dispose()
    const restarted = member({ hub, options: { restartOf: alice, onStrand } })
    expect(await restarted.peer.catchUpCommits()).toBe('stranded')
    expect(observations).toEqual([])
  },
)

test('reports stranded after a commit whose companion data is damaged, until a recovery', async () => {
  const hub = new FakeHub()
  const observations: Array<StrandObservation> = []
  const options: MakeMLSPeerOptions = {
    onStrand: (observation) => {
      observations.push(observation)
    },
  }
  const alice = member({ hub, options })
  const processCommit = alice.mls.processCommit.bind(alice.mls)
  alice.mls.processCommit = async (params) => {
    try {
      await params.context.resolveCarriedTokens?.()
    } catch {
      return { advanced: false, epochBefore: 1, epochAfter: 1, refusal: 'binding' }
    }
    return await processCommit(params)
  }
  await alice.peer.resync()
  const saved: Array<unknown> = []
  const save = alice.appOutbox.putCommitCursor.bind(alice.appOutbox)
  alice.appOutbox.putCommitCursor = async (cursor) => {
    saved.push(cursor)
    await save(cursor)
  }
  const { sealed } = await createFakeCrypto({ epoch: 1, localDID: 'carol' }).sealEntries(
    new Uint8Array([255, 1, 2]),
  )
  const { sequenceID } = await hub.publish({
    senderDID: 'carol',
    topicID: commits,
    retain: 'log',
    payload: encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({
        commit: encodeMemoryCommit({ epoch: 1, committerDID: 'carol', entryIDs: [] }),
        sealedEntries: sealed,
      }),
    }),
  })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(alice.mls.epoch()).toBe(1)
  expect(saved.length).toBeGreaterThan(0)
  for (const cursor of saved) expect(cursor).toMatchObject({ position: sequenceID, unproven: true })
  expect(observations).toEqual([])
  await alice.peer.dispose()

  const restarted = member({ hub, options: { ...options, restartOf: alice } })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
  await publish({ hub, epoch: 1 })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
  expect(restarted.mls.epoch()).toBe(2)
})

test('stays stranded after its own commit on top of a skipped change', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await publish({ hub, epoch: 1, commit: missingEntries(1) })
  await alice.peer.commit({
    build: buildLedgerCommit({ member: alice, tokens: ['role:alice=admin'] }),
  })
  expect(alice.mls.epoch()).toBe(2)
  expect(await alice.peer.catchUpCommits()).toBe('stranded')

  await alice.peer.dispose()
  const restarted = member({ hub, options: { restartOf: alice } })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
})

test('stays stranded when the member that the skipped change removes commits after it', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await publish({ hub, epoch: 1, commit: missingEntries(1, ['bob']) })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  hub.revealTo('alice', await publishUnseen({ hub, epoch: 1, senderDID: 'bob' }))
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(alice.mls.epoch()).toBe(2)
  expect(alice.mls.leaves()).toContain('bob')

  await alice.peer.dispose()
  const restarted = member({ hub, options: { restartOf: alice } })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
})

test('is current again after a recovery replaces the state with the skipped change', async () => {
  const hub = new FakeHub()
  const options = { recovery: { timeoutMs: 1000, deadlineMs: 5000, getDelayMs: () => 0 } }
  const alice = member({ hub, options })
  const bob = member({ hub, did: 'bob', options: { ...options, bodies: ['role:carol=admin'] } })
  await publish({ hub, epoch: 1, commit: missingEntries(1) })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(await bob.peer.catchUpCommits()).toBe('current')
  expect(bob.mls.epoch()).toBe(2)
  expect(await alice.peer.recover()).toMatchObject({ advanced: true })
  expect(alice.mls.epoch()).toBe(3)
  expect(await alice.peer.catchUpCommits()).toBe('current')
})

test('reports stranded for a gap below its position', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await publish({ hub, epoch: 1 })
  await vi.waitFor(() => expect(alice.mls.epoch()).toBe(2))
  await alice.peer.dispose()
  await publish({ hub, epoch: 2, removes: ['bob'] })
  const { sequenceID } = await publish({ hub, epoch: 3 })
  hub.trim(commits, sequenceID)
  const observations: Array<StrandObservation> = []
  const restarted = member({
    hub,
    options: {
      restartOf: alice,
      onStrand: (observation) => {
        observations.push(observation)
      },
    },
  })
  expect(await restarted.peer.catchUpCommits()).toBe('stranded')
  expect(observations.map(({ kind }) => kind)).toEqual(['retention-gap'])
})

test.each(['nothing', 'only an unreadable frame'] as const)(
  'reports stranded for a first read of a trimmed log that still holds %s',
  async (left) => {
    const hub = new FakeHub()
    await publish({ hub, epoch: 1, removes: ['bob'] })
    if (left === 'only an unreadable frame')
      await hub.publish({
        senderDID: 'carol',
        topicID: commits,
        payload: new Uint8Array([0]),
        retain: 'log',
      })
    hub.trim(commits, '000000000002')
    const alice = member({ hub })
    expect(await alice.peer.catchUpCommits()).toBe('stranded')
    expect(await alice.peer.catchUpCommits()).toBe('stranded')
    await alice.peer.dispose()
    const restarted = member({ hub, options: { restartOf: alice } })
    expect(await restarted.peer.catchUpCommits()).toBe('stranded')
    expect(restarted.mls.leaves()).toContain('bob')
  },
)

test.each([
  ['its own unmerged commit', { epoch: 1, senderDID: 'alice' }, 'own-unmerged'],
  ['a commit from a later epoch', { epoch: 3 }, 'ahead'],
] as const)('reports stranded for %s', async (_label, commit, kind) => {
  const hub = new FakeHub()
  const observations: Array<StrandObservation> = []
  const alice = member({
    hub,
    options: {
      onStrand: (observation) => {
        observations.push(observation)
      },
    },
  })
  await alice.peer.resync()
  hub.revealTo('alice', await publishUnseen({ hub, ...commit }))
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(observations.map((observation) => observation.kind)).toEqual([kind])
})

test('reports stranded for a frame of a future version', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const payload = encodeHandshakeFrame({
    kind: HANDSHAKE_KIND.commit,
    payload: new Uint8Array([1]),
  })
  payload[HANDSHAKE_MAGIC.length] = 0xee
  hub.hideFrom('alice', '000000000001')
  await hub.publish({ senderDID: 'carol', topicID: commits, payload, retain: 'log' })
  hub.revealTo('alice', '000000000001')
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
})

test('reports stranded while a recovery is open', async () => {
  const { alice } = await startUnconfirmedRecovery()
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(alice.mls.epoch()).toBe(1)
})

test('reports stranded while the record of a recovery cannot be read', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  expect(await alice.peer.catchUpCommits()).toBe('current')
  await alice.recoveryJournal.put({
    publishID: 'unreadable',
    identity: new Uint8Array(32),
    content: new Uint8Array([0xff]),
  })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
})

test('reports stranded for an incomplete ledger', async () => {
  const hub = new FakeHub()
  const base = createMemoryGroupMLS({ recoverySecret, epoch: 1, localDID: 'alice', members })
  const mls = createMemoryGroupMLS({
    restore: {
      ...base.snapshot(),
      ledgerHead: memoryLedgerHead([memoryEntryID('role:bob=admin')]),
    },
  })
  const alice = member({ hub, options: { mls } })
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
})

test('reports stranded for a peer that the group removed', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  hub.revealTo('alice', await publishUnseen({ hub, epoch: 1, removes: ['alice'] }))
  expect(await alice.peer.catchUpCommits()).toBe('stranded')
  expect(alice.mls.leaves()).toEqual(['bob', 'carol'])
})

test('reports closed for a closed log', async () => {
  const hub = new FakeHub()
  const alice = member({ hub, options: { isLogClosed: () => alice.mls.fold().has('hub') } })
  await alice.peer.resync()
  hub.revealTo('alice', await publishUnseen({ hub, epoch: 1, entries: ['hub=other'] }))
  hub.revealTo('alice', await publishUnseen({ hub, epoch: 2, removes: ['bob'] }))
  expect(await alice.peer.catchUpCommits()).toBe('closed')
  expect(alice.mls.epoch()).toBe(2)

  const fetches = vi.spyOn(hub, 'fetchTopic')
  expect(await alice.peer.catchUpCommits()).toBe('closed')
  expect(fetches.mock.calls.filter(([{ topicID }]) => topicID === commits)).toEqual([])
})

test('rejects when the hub cannot be reached', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const position = await publishUnseen({ hub, epoch: 1, removes: ['bob'] })
  const fetches = vi.spyOn(hub, 'fetchTopic').mockRejectedValue(new Error('hub is down'))
  await expect(alice.peer.catchUpCommits()).rejects.toThrow('hub is down')
  fetches.mockRestore()
  hub.revealTo('alice', position)
  expect(await alice.peer.catchUpCommits()).toBe('current')
  expect(alice.mls.leaves()).toEqual(['alice', 'carol'])
})

test('rejects for a disposed peer, also when it is disposed during the read', async () => {
  const hub = new FakeHub()
  const alice = member({ hub })
  await alice.peer.resync()
  const fetch = hub.fetchTopic.bind(hub)
  let disposed: Promise<void> | undefined
  vi.spyOn(hub, 'fetchTopic').mockImplementation((params) => {
    if (params.topicID === commits) disposed ??= alice.peer.dispose()
    return fetch(params)
  })
  await expect(alice.peer.catchUpCommits()).rejects.toBeInstanceOf(PeerDisposedError)
  expect(disposed).toBeDefined()
  await expect(alice.peer.catchUpCommits()).rejects.toBeInstanceOf(PeerDisposedError)
})

test('refuses a hub-anchored group', async () => {
  onTestFinished(disposeAnchoredApply)
  const { member: anchored } = await createAnchoredApplyFixture()
  await anchored.peer.resync()
  const refused = anchored.peer.catchUpCommits()
  await expect(refused).rejects.toBeInstanceOf(HubActivationError)
  await expect(refused).rejects.toThrow('catchUpCommits')
})

test('refuses a peer without an MLS port', async () => {
  const peer = createGroupPeer({
    logSource: 'loopback:test',
    hub: new FakeHub(),
    crypto: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
    localDID: 'alice',
    protocols: {},
    handlers: {},
  })
  onTestFinished(() => peer.dispose())
  await expect(peer.catchUpCommits()).rejects.toThrow('no MLS port')
})
