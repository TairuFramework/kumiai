import { describe, expect, test } from 'vitest'

import { createMemoryAnchorStore } from './fixtures/anchor.js'
import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('a member removed by a commit it applies keeps its anchor', () => {
  test('the removal writes no new anchor, because nothing rotated', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x77)
    const seen: Array<unknown> = []
    const anchorStore = createMemoryAnchorStore()
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        anchorStore,
        handlers,
      },
    })
    await flush()

    const capturesBefore = anchorStore.captures()
    expect(capturesBefore).toBeGreaterThan(0)
    const anchoredAt = anchorStore.stored()
    expect(anchoredAt?.epoch).toBe(1)

    await bob.peer.dispose()
    hub.detach('bob')
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'owed to bob' } })
    await flush()
    await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1, removes: ['bob'] })
    await flush()

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        members: ['alice', 'bob'],
        handlers,
      },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.crypto.epoch()).toBe(1)
    expect((await restarted.mls.rosterEntries()).map((e) => e.did)).toEqual(['alice'])

    expect(anchorStore.captures()).toBe(capturesBefore)
    expect((await anchorStore.load())?.pending).toBeUndefined()
    expect(anchorStore.stored()?.epoch).toBe(1)
    expect(anchorStore.stored()?.secret).toEqual(anchoredAt?.secret)

    expect(seen).toEqual([{ text: 'owed to bob' }])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
