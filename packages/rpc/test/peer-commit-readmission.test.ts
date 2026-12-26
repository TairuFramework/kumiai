import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test, vi } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { type LaneResultHandlers, settleLaneResult } from '../src/commit-driver.js'
import { commitTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { memoryEntryID } from './fixtures/memory-group-mls.js'
import { adoptJournalledBlob, buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import { storeCommit, storedToken } from './fixtures/stored-commit.js'

const refuse = async () => 'refused' as const

function createHandlers() {
  return {
    onLostMembership: vi.fn(async () => {}),
    onLostLedger: vi.fn(async () => {}),
    onRefused: vi.fn(async () => {}),
    onReenact: vi.fn(async () => {}),
  } satisfies LaneResultHandlers
}

test('a stored commit that the log holds is settled without asking', async () => {
  const f = await storeCommit({ isAccepted: true })
  f.decide(refuse)
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toEqual([])
  expect(f.publications).toEqual([])
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(f.journal.slot()).toBeNull()
})

test('the first commit of a log is recognised', async () => {
  const f = await storeCommit({ isAccepted: true, isFirst: true })
  expect(f.entry.expectedHead).toBeNull()
  f.decide(refuse)
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toEqual([])
  expect(f.publications).toEqual([])
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(f.journal.slot()).toBeNull()
})

test('a stored commit behind another commit is lost without asking', async () => {
  const f = await storeCommit()
  const { hub, recoverySecret, entry } = f
  await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: entry.epoch })
  f.decide(refuse)
  const clear = vi.spyOn(f.journal, 'clear')
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toEqual({
    kind: 'ledger',
    tokens: [storedToken],
    journal: entry.journal,
  })
  expect(f.asked).toEqual([])
  expect(f.publications).toEqual([])
  expect(clear.mock.calls).toEqual([[{ publishID: entry.publishID, outcome: 'lost' }]])
})

test('a stored commit that the log lacks is asked about and published', async () => {
  const f = await storeCommit()
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toEqual([f.entry.publishID])
  expect(f.publications).toHaveLength(1)
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(f.journal.slot()).toBeNull()
})

test('a refused stored commit is not published', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const clear = vi.spyOn(f.journal, 'clear')
  const alice = f.restart()
  const result = await alice.peer.replay()
  const lost = { kind: 'ledger', journal: f.entry.journal, refused: true }
  expect(result).toEqual({ lost })
  const handlers = createHandlers()
  await settleLaneResult({ result, handlers })
  expect(handlers.onRefused).toHaveBeenCalledExactlyOnceWith(lost)
  expect(handlers.onLostLedger).not.toHaveBeenCalled()
  expect(f.asked).toHaveLength(1)
  expect(f.publications).toEqual([])
  expect(clear.mock.calls).toEqual([[{ publishID: f.entry.publishID, outcome: 'refused' }]])
  expect(alice.mls.epoch()).toBe(f.entry.epoch)
})

test.each([true, false])(
  "a trimmed log is settled by the hub's own record (accepted: %s)",
  async (isAccepted) => {
    const f = await storeCommit({ isAccepted, hub: { maxDepth: 1 } })
    const { hub, recoverySecret, entry } = f
    const epoch = entry.epoch + (isAccepted ? 1 : 0)
    await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch })
    if (!isAccepted)
      await publishCommit({ hub, senderDID: 'zoe', recoverySecret, epoch: epoch + 1 })
    f.decide(refuse)
    const before = f.commits().length
    const clear = vi.spyOn(f.journal, 'clear')
    const alice = f.restart()
    const { lost } = await alice.peer.replay()
    expect(lost?.kind).toBe(isAccepted ? undefined : 'ledger')
    expect(f.asked).toEqual([])
    expect(f.publications).toHaveLength(1)
    expect(clear.mock.calls).toEqual([
      [{ publishID: entry.publishID, outcome: isAccepted ? 'installed' : 'lost' }],
    ])
    expect(f.commits()).toHaveLength(before)
  },
)

test('an unreadable log keeps the stored commit', async () => {
  const f = await storeCommit()
  const failure = new Error('The log cannot be read')
  const read = f.hub.fetchTopic.bind(f.hub)
  const reads = vi.spyOn(f.hub, 'fetchTopic').mockImplementation(async (params) => {
    if (params.topicID === commitTopic(f.recoverySecret)) throw failure
    return read(params)
  })
  const alice = f.restart()
  await expect(alice.peer.replay()).rejects.toBe(failure)
  expect(f.asked).toEqual([])
  expect(f.publications).toEqual([])
  expect(f.journal.slot()).toEqual(f.entry)
  reads.mockRestore()
  await alice.peer.replay()
  expect(f.publications).toHaveLength(1)
  expect(f.journal.slot()).toBeNull()
})

test('a failed decision keeps the stored commit', async () => {
  const f = await storeCommit()
  const failure = new Error('The host cannot decide')
  f.decide(async () => {
    throw failure
  })
  const alice = f.restart()
  await expect(alice.peer.replay()).rejects.toBe(failure)
  expect(f.publications).toEqual([])
  expect(f.journal.slot()).toEqual(f.entry)
  const before = f.asked.length
  f.decide(async () => 'admitted')
  await alice.peer.replay()
  expect(f.asked).toHaveLength(before + 1)
  expect(f.publications).toHaveLength(1)
  expect(f.journal.slot()).toBeNull()
})

test('a crash between the refusal and the cleared journal asks again', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const clear = vi.spyOn(f.journal, 'clear').mockRejectedValue(new Error('Crash before the clear'))
  const first = f.restart()
  await expect(first.peer.replay()).rejects.toThrow('Crash before the clear')
  await first.peer.dispose()
  clear.mockRestore()
  const before = f.asked.length
  expect(before).toBeGreaterThan(0)
  expect(f.journal.slot()).toEqual(f.entry)
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toMatchObject({ refused: true })
  expect((await alice.peer.replay()).lost).toBeUndefined()
  expect(f.asked).toHaveLength(before + 1)
  expect(f.publications).toEqual([])
})

test('a sole member applies a refused commit that arrives late', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toMatchObject({ refused: true })
  await f.arrive()
  await alice.peer.catchUpCommits()
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(storedToken)])
  const token = 'signed-token: dave is an admin'
  const build = buildLedgerCommit({ member: alice, tokens: [token] })
  expect(await alice.peer.commit({ build })).toEqual({})
  expect(alice.mls.ledgerIDs()).toEqual([storedToken, token].map(memoryEntryID))
  expect(f.asked).toHaveLength(1)
  expect(f.publications).toEqual([])
})

const nextToken = 'signed-token: dave is an admin'

test('members apply a refused commit that arrives late', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const members = ['alice', 'bob', 'carol']
  const others = ['bob', 'carol'].map((localDID) => f.join(localDID, { members }))
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toMatchObject({ refused: true })
  await f.arrive()
  const build = buildLedgerCommit({ member: alice, tokens: [nextToken] })
  expect(await alice.peer.commit({ build })).toEqual({})
  for (const { peer } of others) await peer.catchUpCommits()
  for (const { mls } of [alice, ...others]) {
    expect(mls.epoch()).toBe(f.entry.epoch + 2)
    expect(mls.ledgerIDs()).toEqual([storedToken, nextToken].map(memoryEntryID))
  }
  expect(f.publications).toEqual([])
})

test('a restart before the late arrival keeps the refused commit', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const first = f.restart()
  await first.peer.replay()
  await first.peer.dispose()
  expect(f.journal.kept()).toEqual([{ ...f.entry, refused: true }])
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toBeUndefined()
  await f.arrive()
  await alice.peer.catchUpCommits()
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(f.journal.kept()).toEqual([])
  expect(f.journal.slot()).toBeNull()
  expect(f.asked).toHaveLength(1)
  expect(f.publications).toEqual([])
})

test.each(['accept', 'install', 'clear'] as const)(
  'a crash at the %s step of a late refused commit is completed after a restart',
  async (step) => {
    const f = await storeCommit()
    f.decide(refuse)
    const failure = new Error('Crash')
    let isCrashing = true
    const first = f.restart({
      adoptJournalled: (blob) => {
        if (step === 'install' && isCrashing) throw failure
        adoptJournalledBlob(first.mls, blob)
      },
    })
    await first.peer.replay()
    await f.arrive()
    const crashes = {
      accept: () => vi.spyOn(f.journal, 'acceptRefused').mockRejectedValue(failure),
      install: () => undefined,
      clear: () => vi.spyOn(f.journal, 'clear').mockRejectedValue(failure),
    }
    const crash = crashes[step]()
    await expect(first.peer.catchUpCommits()).rejects.toBe(failure)
    await first.peer.dispose()
    crash?.mockRestore()
    isCrashing = false
    expect(f.journal.kept()).toHaveLength(step === 'accept' ? 1 : 0)
    if (step !== 'accept') expect(f.journal.slot()?.acceptedAs).toBeDefined()
    const alice = f.restart()
    await alice.peer.replay()
    await alice.peer.catchUpCommits()
    expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
    expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(storedToken)])
    expect(f.journal.slot()).toBeNull()
    expect(f.journal.kept()).toEqual([])
    const build = buildLedgerCommit({ member: alice, tokens: [nextToken] })
    expect(await alice.peer.commit({ build })).toEqual({})
    expect(f.asked).toHaveLength(1)
    expect(f.publications).toEqual([])
  },
)

test('a stored commit is lost to a refused one that arrives late', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const first = f.restart()
  await first.peer.replay()
  const failing = vi.spyOn(f.hub, 'publish').mockRejectedValue(new Error('No answer from the hub'))
  const build = buildLedgerCommit({ member: first, tokens: [nextToken] })
  await expect(first.peer.commit({ build })).rejects.toThrow('No answer from the hub')
  await first.peer.dispose()
  failing.mockRestore()
  const next = f.journal.slot()
  expect(next?.bodies).toEqual([nextToken])
  await f.arrive()
  f.decide(async () => 'admitted')
  const alice = f.restart()
  expect((await alice.peer.replay()).lost).toMatchObject({ kind: 'ledger', tokens: [nextToken] })
  await alice.peer.catchUpCommits()
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(storedToken)])
  expect(f.asked).toEqual([f.entry.publishID])
  expect(f.journal.putWhileOccupied()).toBe(0)
})

test('another commit of this member does not apply a refused one', async () => {
  const f = await storeCommit()
  const { hub, recoverySecret, entry } = f
  f.decide(refuse)
  const alice = f.restart()
  await alice.peer.replay()
  await publishCommit({
    hub,
    senderDID: 'alice',
    recoverySecret,
    epoch: entry.epoch,
    entries: [nextToken],
  })
  await alice.peer.catchUpCommits()
  expect(alice.mls.epoch()).toBe(entry.epoch)
  expect(f.journal.slot()).toBeNull()
  expect(f.journal.kept()).toHaveLength(1)
  const build = buildLedgerCommit({ member: alice, tokens: [] })
  await expect(alice.peer.commit({ build })).rejects.toBeInstanceOf(RecoveryRequiredError)
})

test('a new commit that wins leaves the refused one unapplied', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const alice = f.restart()
  await alice.peer.replay()
  const accept = vi.spyOn(f.journal, 'acceptRefused')
  const build = buildLedgerCommit({ member: alice, tokens: [nextToken] })
  expect(await alice.peer.commit({ build })).toEqual({})
  await expect(f.arrive()).rejects.toThrow()
  await alice.peer.catchUpCommits()
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
  expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(nextToken)])
  expect(accept).not.toHaveBeenCalled()
  expect(f.publications).toEqual([])
})

test('one of several refused commits arrives late', async () => {
  const f = await storeCommit()
  f.decide(refuse)
  const first = f.restart()
  await first.peer.replay()
  const failing = vi.spyOn(f.hub, 'publish').mockRejectedValue(new Error('No answer from the hub'))
  const build = buildLedgerCommit({ member: first, tokens: [nextToken] })
  await expect(first.peer.commit({ build })).rejects.toThrow('No answer from the hub')
  await first.peer.dispose()
  failing.mockRestore()
  const alice = f.restart()
  await alice.peer.replay()
  expect(f.journal.kept()).toHaveLength(2)
  await f.arrive()
  await alice.peer.catchUpCommits()
  expect(alice.mls.ledgerIDs()).toEqual([memoryEntryID(storedToken)])
  expect(f.asked).toHaveLength(2)
  expect(
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) }),
  ).toEqual({})
  expect(alice.mls.epoch()).toBe(f.entry.epoch + 2)
})

test('an empty journal reads nothing', async () => {
  const hub = new FakeHub()
  const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret: new Uint8Array(32).fill(6) })
  await alice.peer.replay()
  const reads = vi.spyOn(hub, 'fetchTopic')
  await alice.peer.replay()
  expect(reads).not.toHaveBeenCalled()
  await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
  expect(reads.mock.calls.filter(([{ limit }]) => limit === 1)).toEqual([])
  await alice.peer.dispose()
})
