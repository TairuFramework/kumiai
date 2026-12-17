import { createMemoryRecoveryJournal, FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { createMemoryAppCursorStore } from './fixtures/app-cursor.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { createMemoryCommitJournal } from './fixtures/journal.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { adoptJournalledBlob } from './fixtures/peer.js'

const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
})

type Protocols = { room: typeof room }

async function startPeerWithLocalDID(localDID: string) {
  const hub = new FakeHub()
  const recoverySecret = new Uint8Array(32).fill(0x70)
  const crypto = createFakeCrypto({ epoch: 1, localDID })
  const mls = createMemoryGroupMLS({
    recoverySecret,
    epoch: 1,
    localDID,
    members: [localDID],
    onAdvance: (e) => crypto.setEpoch(e),
  })
  const journal = createMemoryCommitJournal()
  const anchorStore = createMemoryAnchorStore()
  const appCursorStore = createMemoryAppCursorStore()
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    appOutbox: createMemoryAppOutbox(),
    appOutboxLimit: 128,
    hub,
    crypto,
    mls,
    journal,
    recoveryJournal: createMemoryRecoveryJournal(),
    anchorStore,
    appCursorStore,
    adoptJournalled: async (blob) => {
      adoptJournalledBlob(mls, blob)
    },
    localDID,
    protocols: { room },
    handlers: { room: {} } as never,
  })
  await peer.resync()
  return peer
}

describe('the topic guards sit on the paths a host actually reaches', () => {
  test('createGroupPeer rejects a NUL-bearing localDID at init', async () => {
    await expect(startPeerWithLocalDID('did:key:z\0evil')).rejects.toThrow(/scope/)
  })

  test('createGroupPeer rejects a lone-surrogate localDID at init', async () => {
    await expect(startPeerWithLocalDID('did:key:z\uD800')).rejects.toThrow(/scope/)
  })

  test('.to() rejects a lone-surrogate target DID', async () => {
    const peer = await startPeerWithLocalDID('did:key:zalice')
    await expect(peer.protocol('room').to('did:key:z\uD800')).rejects.toThrow(/scope/)
    await peer.dispose()
  })

  test('.to() rejects a NUL-bearing target DID', async () => {
    const peer = await startPeerWithLocalDID('did:key:zalice')
    await expect(peer.protocol('room').to('did:key:z\0evil')).rejects.toThrow(/scope/)
    await peer.dispose()
  })
})
