import { createInception } from '@kokuin/controller'
import { FakeHub } from '@kumiai/rpc-testing'
import { fromUTF } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import { decodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame } from '../src/handshake.js'
import { decodeLedgerEntries, encodeLedgerEntries } from '../src/ledger-entries.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

test('the sealed commit blob round-trips ledger entries and carried capability tokens', () => {
  const blob = { entries: ['ledger-entry'], tokens: ['capability-token', 'holder-grant'] }
  expect(decodeLedgerEntries(encodeLedgerEntries(blob))).toEqual({ ...blob, controllerChains: [] })
})

test('peer opens a companion once when both token and ledger resolvers are consumed', async () => {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x42)
  const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
  const open = vi.spyOn(bob.crypto, 'openEntries')
  const process = bob.mls.processCommit.bind(bob.mls)
  vi.spyOn(bob.mls, 'processCommit').mockImplementation(async (params) => {
    expect(await params.context.resolveCarriedTokens?.()).toEqual([])
    return process(params)
  })
  try {
    await bob.peer.resync()
    await publishCommit({
      hub,
      senderDID: 'alice',
      recoverySecret,
      epoch: 1,
      entries: ['new ledger entry'],
    })
    await bob.peer.resync()
    expect(bob.mls.epoch()).toBe(2)
    expect(open).toHaveBeenCalledOnce()
  } finally {
    await bob.peer.dispose()
  }
})

test('a framed commit carries tokens privately and replays them after restart', async () => {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x41)
  const token = 'carried-capability-that-must-remain-sealed'
  const controllerChains = [
    [await createInception({ seed: new Uint8Array(32).fill(95), profile: 0 })],
  ]
  const journal = createMemoryCommitJournal()
  const seed = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { journal } })
  await seed.peer.resync()
  const build = buildLedgerCommit({ member: seed, tokens: ['ledger-entry'] })
  await expect(
    seed.peer.commit({
      controllerChains,
      build: async () => ({
        ...(await build()),
        tokens: [token],
        onAccepted: async () => {
          throw new Error('simulated restart')
        },
      }),
    }),
  ).rejects.toThrow('simulated restart')
  expect(journal.slot()?.controllerChains).toEqual(controllerChains)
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
      controllerChains,
    })
    for (const bytes of [frame.commit, published.payload]) {
      expect(Buffer.from(bytes).includes(fromUTF(token))).toBe(false)
    }
  } finally {
    await restarted.peer.dispose()
  }
})

test('the author refuses evidence over budget before publishing or journalling a commit', async () => {
  const event = await createInception({ seed: new Uint8Array(32).fill(96), profile: 0 })
  const hub = new FakeHub()
  const journal = createMemoryCommitJournal()
  const alice = makeMLSPeer({
    hub,
    localDID: 'alice',
    recoverySecret: new Uint8Array(32).fill(64),
    options: { journal },
  })
  try {
    await alice.peer.resync()
    const published = hub.published.length
    await expect(
      alice.peer.commit({
        controllerChains: Array.from({ length: 33 }, () => [event]),
        build: buildLedgerCommit({ member: alice, tokens: [] }),
      }),
    ).rejects.toThrow(/controller evidence exceeds pages/)
    expect(hub.published).toHaveLength(published)
    expect(journal.slot()).toBeNull()
    expect(alice.mls.epoch()).toBe(1)
  } finally {
    await alice.peer.dispose()
  }
})
