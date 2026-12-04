import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = (ms = 40) => new Promise((r) => setTimeout(r, ms))

const members = ['alice', 'bob', 'carol']

async function settleOrHang<T>(promise: Promise<T>, ms: number): Promise<T | 'HUNG'> {
  return await Promise.race([
    promise.then(
      (value) => value,
      () => 'settled (rejected)' as unknown as T,
    ),
    new Promise<'HUNG'>((resolve) => setTimeout(() => resolve('HUNG'), ms)),
  ])
}

describe('dispose during an in-flight heal', () => {
  test('settles recover(), and the lane operation queued behind it', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x71)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 5000, getDelayMs: () => 5, deadlineMs: 10000 },
      },
    })
    await flush()

    const healing = bob.peer.recover()
    const queued = bob.peer.replay()
    await flush(80)

    await bob.peer.dispose()

    expect(await settleOrHang(healing, 1500)).not.toBe('HUNG')
    expect(await settleOrHang(queued, 1500)).not.toBe('HUNG')
  })

  test('the ledger gather settles on its own timer, needing no drain', async () => {
    const hub = new FakeHub()
    const rs = new Uint8Array(32).fill(0x72)

    const bobCrypto = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const bobMLS = createMemoryGroupMLS({
      recoverySecret: rs,
      epoch: 1,
      localDID: 'bob',
      members,
      serveLedger: (ledger) => ledger.slice(0, ledger.length - 1),
      onAdvance: (e) => bobCrypto.setEpoch(e),
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret: rs,
      options: {
        mls: bobMLS,
        crypto: bobCrypto,
        members,
        recovery: { timeoutMs: 300, getDelayMs: () => 5, deadlineMs: 800 },
      },
    })
    await flush()
    await bob.peer.commit({
      build: buildLedgerCommit({ member: bob, tokens: ['role:carol=admin', 'role:dave=admin'] }),
    })
    await flush()

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret: rs,
      options: {
        epoch: 1,
        members,
        recovery: { timeoutMs: 300, getDelayMs: () => 5, deadlineMs: 800 },
      },
    })
    await flush()
    await alice.peer.recover()
    expect(await alice.mls.isLedgerComplete()).toBe(false)

    const queued = alice.peer.replay()
    await flush(40)
    await alice.peer.dispose()

    expect(await settleOrHang(queued, 1500)).not.toBe('HUNG')

    await bob.peer.dispose()
  })
})
