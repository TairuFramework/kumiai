import { describe, expect, test } from 'vitest'

import { publishCommit } from './fixtures/commits.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('a returning peer reads the retained app frames of every epoch it walks past', () => {
  test('frames from several epochs inside one segment all arrive, each read at its own epoch', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x71)
    const seen: Array<unknown> = []

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 1, members: ['alice', 'bob'] },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: ['alice', 'bob'],
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(1)

    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at one' } })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at two' } })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'at three' } })
    await flush()

    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(1)
    expect(seen).toEqual([])

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(3)
    expect(restarted.peer.anchorEpoch()).toBe(1)
    expect(seen).toEqual([{ text: 'at one' }, { text: 'at two' }, { text: 'at three' }])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('frames from two segments either side of a roster change all arrive, in publish order', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x72)
    const seen: Array<unknown> = []

    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: ['alice', 'bob', 'carol'],
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: ['alice', 'bob', 'carol'],
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()
    expect(bob.peer.anchorEpoch()).toBe(1)

    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'first segment, epoch 1' } })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'first segment, epoch 2' } })
    await flush()
    expect(alice.mls.epoch()).toBe(2)
    expect(alice.peer.anchorEpoch()).toBe(1)

    await publishCommit({
      hub,
      senderDID: 'admin',
      recoverySecret,
      epoch: 2,
      removes: ['carol'],
    })
    await flush()
    expect(alice.mls.epoch()).toBe(3)
    expect(alice.peer.anchorEpoch()).toBe(3)

    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'second segment, epoch 3' } })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'second segment, epoch 4' } })
    await flush()
    expect(alice.mls.epoch()).toBe(4)
    expect(alice.peer.anchorEpoch()).toBe(3)
    expect(seen).toEqual([])

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(4)
    expect(restarted.peer.anchorEpoch()).toBe(3)
    expect(restarted.mls.leaves()).not.toContain('carol')
    expect(seen).toEqual([
      { text: 'first segment, epoch 1' },
      { text: 'first segment, epoch 2' },
      { text: 'second segment, epoch 3' },
      { text: 'second segment, epoch 4' },
    ])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
