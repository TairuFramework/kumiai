import { expect, test } from 'vitest'

import { decodeCommitFrame } from '../src/commit-frame.js'
import { decodeHandshakeFrame } from '../src/handshake.js'
import { decodeLedgerEntries } from '../src/ledger-entries.js'
import { publishCommit } from './fixtures/commits.js'
import { storeCommit } from './fixtures/stored-commit.js'

for (const kind of ['ledger', 'invite', 'remove', 'renew'] as const) {
  test(`an uncertain non-replayable ${kind} resends its exact stored bytes`, async () => {
    const f = await storeCommit({ replay: false, kind })
    const alice = f.restart()
    if (f.original == null) throw new Error('Missing publication')
    const frame = decodeCommitFrame(decodeHandshakeFrame(f.original.payload).payload)
    expect(
      decodeLedgerEntries(await alice.crypto.openEntries(frame.sealedEntries)).entries,
    ).toEqual(f.entry.bodies)
    expect((await alice.peer.replay()).lost).toBeUndefined()
    expect(f.publications).toHaveLength(1)
    expect(f.publications[0]).toEqual(f.original)
    expect(f.entry.bodies).toHaveLength(1)
    expect(f.entry.replay).toBe(false)
  })
  test(`a known lost non-replayable ${kind} offers no standalone bodies`, async () => {
    const f = await storeCommit({ replay: false, kind })
    await publishCommit({
      hub: f.hub,
      senderDID: 'zoe',
      recoverySecret: f.recoverySecret,
      epoch: f.entry.epoch,
    })
    const alice = f.restart()
    const { lost } = await alice.peer.replay()
    expect(lost).toMatchObject({ kind, journal: f.entry.journal })
    if (lost?.kind === 'ledger' && lost.refused !== true) expect(lost.tokens).toEqual([])
    expect(f.publications).toEqual([])
  })
  test(`a refused non-replayable ${kind} can still be accepted late`, async () => {
    const f = await storeCommit({ replay: false, kind })
    f.decide(async () => 'refused')
    const alice = f.restart()
    expect((await alice.peer.replay()).lost).toMatchObject({ kind, refused: true })
    expect(f.publications).toEqual([])
    await f.arrive()
    await alice.peer.catchUpCommits()
    expect(alice.mls.epoch()).toBe(f.entry.epoch + 1)
    expect(f.journal.kept()).toEqual([])
  })
}
