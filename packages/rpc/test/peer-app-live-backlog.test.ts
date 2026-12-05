import { describe, expect, test } from 'vitest'

import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('the live lane replays a reconnecting member its mailbox backlog', () => {
  test('a peer whose transport dropped still reads the ephemeral messages sent at its epoch', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x37)
    const seen: Array<unknown> = []

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/changed': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { text: 'before lunch' } })
    for (let i = 0; i < 10; i++) {
      await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    }
    await flush()
    expect(alice.mls.epoch()).toBe(11)
    expect(seen).toEqual([])

    hub.reattach('bob')
    hub.redeliver('bob')
    await flush()

    expect(bob.mls.epoch()).toBe(11)
    expect(seen).toEqual([{ text: 'before lunch' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
