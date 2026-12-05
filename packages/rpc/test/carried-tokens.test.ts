import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF } from '@sozai/codec'
import { expect, test } from 'vitest'

import { decodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame } from '../src/handshake.js'
import { decodeLedgerEntries, encodeLedgerEntries } from '../src/ledger-entries.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

test('the sealed commit blob round-trips ledger entries and carried capability tokens', () => {
  const blob = { entries: ['ledger-entry'], tokens: ['capability-token', 'holder-grant'] }
  expect(decodeLedgerEntries(encodeLedgerEntries(blob))).toEqual(blob)
})

test('a framed commit carries tokens privately and replays them after restart', async () => {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x41)
  const token = 'carried-capability-that-must-remain-sealed'
  const journal = createMemoryCommitJournal()
  const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
  await seed.peer.resync()
  const build = buildLedgerCommit({ member: seed, tokens: ['ledger-entry'] })
  await expect(
    seed.peer.commit({
      build: async () => ({
        ...(await build()),
        tokens: [token],
        onAccepted: async () => {
          throw new Error('simulated restart')
        },
      }),
    }),
  ).rejects.toThrow('simulated restart')
  expect(journal.slot()?.tokens).toEqual([token])
  const entry = journal.slot()
  if (entry == null) throw new Error('Missing journal')
  await seed.peer.dispose()
  const restartHub = new FakeHub()
  const replay = createMemoryCommitJournal({ slot: { ...entry, acceptedAs: undefined } })
  const restarted = makeMLSPeer({
    hub: restartHub,
    localDID: 'alice',
    recoverySecret,
    options: { restartOf: seed, journal: replay },
  })
  try {
    await restarted.peer.replay()
    const published = restartHub.published[0]
    if (published == null) throw new Error('Missing replay frame')
    const frame = decodeCommitFrame(decodeHandshakeFrame(published.payload).payload)
    expect(
      decodeLedgerEntries(
        await createFakeCrypto({ epoch: entry.epoch, localDID: 'alice' }).openEntries(
          frame.sealedEntries,
        ),
      ),
    ).toEqual({
      entries: ['ledger-entry'],
      tokens: [token],
    })
    for (const bytes of [frame.commit, published.payload]) {
      expect(Buffer.from(bytes).includes(fromUTF(token))).toBe(false)
    }
  } finally {
    await restarted.peer.dispose()
  }
})
