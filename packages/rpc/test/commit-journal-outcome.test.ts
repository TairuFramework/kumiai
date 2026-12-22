import { HeadMismatchError } from '@kumiai/hub-protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, expect, test, vi } from 'vitest'

import { createAnchoredCommitHarness } from './fixtures/adoption-write-ahead.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import { prepareUnconfirmedRecovery } from './fixtures/unconfirmed-recovery.js'

test.each([false, true])('live publication records its outcome (rebuild: %s)', async (rebuild) => {
  const hub = new FakeHub()
  const publish = hub.publish.bind(hub)
  let first = true
  vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
    if (rebuild && first && params.publishID != null) {
      first = false
      throw new HeadMismatchError()
    }
    return publish(params)
  })
  const journal = createMemoryCommitJournal()
  const clear = vi.spyOn(journal, 'clear')
  const put = vi.spyOn(journal, 'put')
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(49),
    options: { journal },
  })
  try {
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    expect(clear.mock.calls).toEqual(
      put.mock.calls.map(([entry], index) => [
        {
          publishID: entry.publishID,
          outcome: rebuild && index === 0 ? 'rebuilding' : 'installed',
        },
      ]),
    )
  } finally {
    await alice.peer.dispose()
  }
})

test.each([false, true])('replay records installation (accepted: %s)', async (accepted) => {
  const hub = new FakeHub()
  const journal = createMemoryCommitJournal()
  const clear = vi.spyOn(journal, 'clear')
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(50),
    options: { journal },
  })
  const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
  try {
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) }),
    ).rejects.toThrow('offline')
    const entry = await journal.get()
    if (entry == null) throw new Error('Missing journal')
    publish.mockRestore()
    if (accepted) await journal.markAccepted({ publishID: entry.publishID, sequenceID: '1' })
    await alice.peer.replay()
    expect(clear.mock.calls).toEqual([[{ publishID: entry.publishID, outcome: 'installed' }]])
  } finally {
    await alice.peer.dispose()
  }
})

test('anchored head rejection records loss', async () => {
  const h = createAnchoredCommitHarness()
  const clear = vi.spyOn(h.journal, 'clear')
  await h.lane.rejectHead({ entry: h.entry })
  expect(clear.mock.calls).toEqual([[{ publishID: h.entry.publishID, outcome: 'lost' }]])
})

test('replay of a superseded epoch records loss', async () => {
  const hub = new FakeHub()
  const journal = createMemoryCommitJournal()
  const clear = vi.spyOn(journal, 'clear')
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(51),
    options: { journal },
  })
  const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
  try {
    await expect(
      alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) }),
    ).rejects.toThrow('offline')
    const entry = await journal.get()
    if (entry == null) throw new Error('Missing journal')
    alice.mls.adopt(alice.mls.buildCommit([]))
    publish.mockRestore()
    await alice.peer.replay()
    expect(clear.mock.calls).toEqual([[{ publishID: entry.publishID, outcome: 'lost' }]])
  } finally {
    await alice.peer.dispose()
  }
})

afterEach(() => vi.useRealTimers())

test('adopted recovery clears the deferred commit as recovered', async () => {
  const journal = createMemoryCommitJournal()
  const clear = vi.spyOn(journal, 'clear')
  const s = await prepareUnconfirmedRecovery({ journal })
  s.restorePublish()
  const apply = s.alice.mls.applyRecovery.bind(s.alice.mls)
  vi.spyOn(s.alice.mls, 'applyRecovery').mockImplementation(async (params) => {
    const pending = await apply(params)
    if (pending == null || 'renewalRequired' in pending) return pending
    return {
      ...pending,
      onAccepted: async () => {
        await pending.onAccepted()
        await journal.put({
          publishID: 'deferred',
          expectedHead: null,
          epoch: 1,
          kind: 'ledger',
          tokens: [],
          bodies: [],
          commit: new Uint8Array([1]),
          journal: new Uint8Array([2]),
        })
      },
    }
  })
  await s.alice.peer.recover()
  expect(clear.mock.calls).toEqual([[{ publishID: 'deferred', outcome: 'recovered' }]])
})
