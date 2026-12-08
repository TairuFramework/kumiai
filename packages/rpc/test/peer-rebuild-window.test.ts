import { BroadcastClient } from '@kumiai/broadcast'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test, vi } from 'vitest'

import { PeerDisposedError } from '../src/errors.js'
import { publishCommit } from './fixtures/commits.js'
import { makeMLSPeer, type TestPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

const MEMBERS = ['alice', 'bob', 'carol']

async function holdTeardownOf(member: TestPeer) {
  let held: BroadcastClient | undefined
  const dispatchSpy = vi.spyOn(BroadcastClient.prototype, 'dispatch').mockImplementation(function (
    this: BroadcastClient,
  ) {
    held = this
    return Promise.resolve()
  })
  await member.peer.protocol('chat').dispatch('chat/changed', { data: {} })
  dispatchSpy.mockRestore()
  if (held == null) throw new Error('no client captured')

  let release!: () => void
  const gate = new Promise<void>((resolve) => {
    release = resolve
  })
  let entered = false
  const dispose = BroadcastClient.prototype.dispose
  vi.spyOn(BroadcastClient.prototype, 'dispose').mockImplementation(function (
    this: BroadcastClient,
    ...args: Parameters<BroadcastClient['dispose']>
  ) {
    if (this !== held) return dispose.apply(this, args)
    entered = true
    return gate.then(() => dispose.apply(this, args))
  })
  return { release, entered: () => entered }
}

function callEach(member: TestPeer): Array<Promise<unknown>> {
  const chat = member.peer.protocol('chat')
  const dispatching: Promise<unknown> = chat.dispatch('chat/changed', { data: { n: 1 } })
  const requesting: Promise<unknown> = chat.request('chat/echo', {
    param: { n: 2 },
    timeoutMs: 1000,
  })
  const gathering: Promise<unknown> = chat.gather('chat/echo', {
    param: { n: 3 },
    quorum: 1,
    timeoutMs: 1000,
  })
  const directing: Promise<unknown> = chat.to('alice')
  return [dispatching, requesting, gathering, directing]
}

afterEach(() => {
  vi.restoreAllMocks()
})

describe('calls landing mid-rebuild wait for the next epoch', () => {
  test('ephemeral dispatch, request, gather and to() are served on the new epoch', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xa4)
    const aliceSaw: Array<unknown> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: {
          'chat/changed': (ctx: { data: unknown }) => void aliceSaw.push(ctx.data),
          'chat/echo': (ctx: { param: unknown }) => ctx.param,
        },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    await flush()

    const hold = await holdTeardownOf(bob)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()
    expect(hold.entered()).toBe(true)
    expect(alice.peer.anchorEpoch()).toBe(2)

    const settled = Promise.allSettled(callEach(bob))
    await flush()
    hold.release()
    const [dispatched, requested, gathered, directed] = await settled

    expect(dispatched).toEqual({ status: 'fulfilled', value: undefined })
    expect(requested).toEqual({ status: 'fulfilled', value: { n: 2 } })
    expect(gathered).toEqual({
      status: 'fulfilled',
      value: [{ senderDID: 'alice', value: { n: 3 } }],
    })
    expect(directed?.status).toBe('fulfilled')
    await flush()
    expect(aliceSaw).toEqual([{ n: 1 }])
    expect(bob.peer.anchorEpoch()).toBe(2)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a gather aborted while it waits resolves empty before the rebuild ends', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xa6)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/echo': (ctx: { param: unknown }) => ctx.param },
      },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    await flush()

    const hold = await holdTeardownOf(bob)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()
    expect(hold.entered()).toBe(true)

    const controller = new AbortController()
    const gathered = bob.peer
      .protocol('chat')
      .gather('chat/echo', { param: {}, quorum: 1, timeoutMs: 1000, signal: controller.signal })
    await flush()
    controller.abort()
    await expect(gathered).resolves.toEqual([])

    hold.release()
    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a peer disposed while a call waits rejects the call as disposed', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xa5)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    await flush()

    const hold = await holdTeardownOf(bob)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1, removes: ['carol'] })
    await flush()
    expect(hold.entered()).toBe(true)

    const settled = Promise.allSettled(callEach(bob))
    await flush()
    const disposed = bob.peer.dispose()
    hold.release()
    const results = await settled
    for (const result of results) {
      expect(result.status).toBe('rejected')
      expect((result as PromiseRejectedResult).reason).toBeInstanceOf(PeerDisposedError)
    }
    await disposed

    await alice.peer.dispose()
  })
})

describe('frames landing mid-rebuild on an unchanged topic reach the next epoch', () => {
  test('an event that lands while the epoch runtime rebuilds reaches the handler', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xa7)
    const bobSaw: Array<unknown> = []
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/changed': (ctx: { data: unknown }) => void bobSaw.push(ctx.data) },
      },
    })
    await flush()

    const hold = await holdTeardownOf(bob)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
    expect(hold.entered()).toBe(true)
    expect(bob.peer.anchorEpoch()).toBe(1)

    await alice.peer.protocol('chat').dispatch('chat/changed', { data: { n: 1 } })
    await flush()
    expect(bobSaw).toEqual([])
    hold.release()
    await flush()
    expect(bobSaw).toEqual([{ n: 1 }])

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a directed request that lands while the epoch runtime rebuilds is answered', async () => {
    const hub = new FakeHub()
    const recoverySecret = new Uint8Array(32).fill(0xa8)
    const alice = makeMLSPeer({
      hub,
      localDID: 'alice',
      recoverySecret,
      options: { epoch: 1, members: MEMBERS },
    })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        members: MEMBERS,
        handlers: { 'chat/echo': (ctx: { param: unknown }) => ctx.param },
      },
    })
    await flush()

    const hold = await holdTeardownOf(bob)
    await publishCommit({ hub, senderDID: 'admin', recoverySecret, epoch: 1 })
    await flush()
    expect(hold.entered()).toBe(true)

    const directed = await alice.peer.protocol('chat').to('bob')
    const answered = directed.request('chat/echo', { param: { n: 4 } })
    await flush()
    hold.release()
    await expect(answered).resolves.toEqual({ n: 4 })

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
