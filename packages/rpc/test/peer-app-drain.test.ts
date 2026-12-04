import { describe, expect, test, vi } from 'vitest'

import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { fakeEpochSecret } from './fixtures/fake-crypto.js'
import { buildLedgerCommit, makeMLSPeer } from './fixtures/peer.js'
import { deferred } from './fixtures/single-connection-host.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('app frames outlive the commits that leave their epoch', () => {
  test('a peer that was restarted still reads the messages sent at its epoch', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x40)
    const seen: Array<unknown> = []
    const handlers = { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()

    hub.detach('bob')

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'before lunch' } })
    for (let i = 0; i < 10; i++) {
      await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    }
    await flush()
    expect(alice.mls.epoch()).toBe(11)
    expect(seen).toEqual([])

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        restartOf: bob,
        handlers,
      },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(11)
    expect(seen).toEqual([{ text: 'before lunch' }])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })

  test('a peer reads the messages sent at an epoch it was never online for', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x41)
    const seen: Array<unknown> = []

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    await flush()

    for (let i = 0; i < 2; i++) {
      await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    }
    expect(alice.mls.epoch()).toBe(3)
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'sent at epoch three' } })
    for (let i = 0; i < 3; i++) {
      await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    }
    await flush()
    expect(alice.mls.epoch()).toBe(6)
    expect(alice.peer.anchorEpoch()).toBe(1)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    expect(bob.mls.epoch()).toBe(6)
    expect(seen).toEqual([{ text: 'sent at epoch three' }])

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a peer reads a message sent at its own epoch that reached the log after the commit leaving it', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x42)
    const seen: Array<unknown> = []

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const carol = makeMLSPeer({ hub, localDID: 'carol', recoverySecret, options: { epoch: 1 } })
    await flush()

    const submitted = deferred<void>()
    const release = deferred<void>()
    const landed = deferred<void>()
    const acknowledge = deferred<void>()
    const publish = hub.publish.bind(hub)
    const appTopic = protocolTopic({
      secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
      epoch: 1,
      protocol: 'chat',
    })
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID !== 'alice' || params.topicID !== appTopic) return publish(params)
      submitted.resolve()
      await release.promise
      const result = await publish(params)
      landed.resolve()
      await acknowledge.promise
      return result
    })
    hub.detach('alice')
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'raced the commit' } })
    await submitted.promise
    await carol.peer.commit({ build: buildLedgerCommit({ member: carol, tokens: [] }) })
    await flush()
    expect(carol.mls.epoch()).toBe(2)
    expect(alice.mls.epoch()).toBe(1)

    release.resolve()
    await landed.promise

    const commits = hub.published.filter((m) => m.topicID === commitTopic(recoverySecret))
    const posted = hub.published.filter(
      (m) =>
        m.topicID ===
        protocolTopic({
          secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
          epoch: 1,
          protocol: 'chat',
        }),
    )
    expect(commits).toHaveLength(1)
    expect(posted).toHaveLength(1)
    const [postedFrame] = posted
    const [commitFrame] = commits
    expect(
      postedFrame !== undefined &&
        commitFrame !== undefined &&
        postedFrame.sequenceID > commitFrame.sequenceID,
    ).toBe(true)

    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    expect(bob.mls.epoch()).toBe(2)
    expect(seen).toEqual([{ text: 'raced the commit' }])

    await alice.peer.dispose()
    acknowledge.resolve()
    await carol.peer.dispose()
    await bob.peer.dispose()
  })

  test('a returning peer is given the logged history and none of the ephemeral history', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x43)
    const posted: Array<unknown> = []
    const changed: Array<unknown> = []
    const handlers = {
      'chat/posted': (ctx: { data: unknown }) => void posted.push(ctx.data),
      'chat/changed': (ctx: { data: unknown }) => void changed.push(ctx.data),
    }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, handlers },
    })
    await flush()

    await bob.peer.dispose()
    hub.detach('bob')

    await alice.peer
      .protocol('chat')
      .dispatch('chat/changed', { data: { text: 'alice is typing' } })
    await alice.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'alice said something' } })
    await alice.peer.commit({ build: buildLedgerCommit({ member: alice, tokens: [] }) })
    await flush()
    expect(posted).toEqual([])
    expect(changed).toEqual([])

    const restarted = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { restartOf: bob, handlers },
    })
    hub.reattach('bob')
    await flush()

    expect(restarted.mls.epoch()).toBe(2)
    expect(posted).toEqual([{ text: 'alice said something' }])
    expect(changed).toEqual([])

    await alice.peer.dispose()
    await restarted.peer.dispose()
  })
})
