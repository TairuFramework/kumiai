import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { afterEach, describe, expect, test } from 'vitest'

import { createGroupPeer, type GroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const chat = {
  'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'string' } },
  'chat/changed': { type: 'event', data: { type: 'object' } },
} as const satisfies ProtocolDefinition
type Protocols = { chat: typeof chat }

type SlowHub = {
  hub: FakeHub
  acknowledge: () => void
}

function createSlowHub(slowDID: string): SlowHub {
  const hub = new FakeHub()
  const subscribe = hub.subscribe.bind(hub)
  let acknowledge = (): void => {}
  const acknowledged = new Promise<void>((resolve) => {
    acknowledge = resolve
  })
  hub.subscribe = async (params) => {
    if (params.subscriberDID === slowDID) await acknowledged
    await subscribe(params)
  }
  return { hub, acknowledge }
}

const peers: Array<GroupPeer<Protocols>> = []

type MakePeerParams = { hub: FakeHub; localDID: string; onChanged?: () => void }

function makePeer({ hub, localDID, onChanged = () => {} }: MakePeerParams): GroupPeer<Protocols> {
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto: createFakeCrypto({ epoch: 1, localDID }),
    localDID,
    protocols: { chat },
    handlers: {
      chat: { 'chat/echo': () => `hello from ${localDID}`, 'chat/changed': onChanged },
    } as never,
  })
  peers.push(peer)
  return peer
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 30))

afterEach(async () => {
  await Promise.all(peers.splice(0).map((peer) => peer.dispose()))
})

describe('requests sent before the hub acknowledges the own subscription', () => {
  test('gather receives every reply', async () => {
    const { hub, acknowledge } = createSlowHub('alice')
    const alice = makePeer({ hub, localDID: 'alice' })
    makePeer({ hub, localDID: 'bob' })
    makePeer({ hub, localDID: 'carol' })
    await settle()
    const gathered = alice.protocol('chat').gather('chat/echo', {
      param: {},
      quorum: 2,
      timeoutMs: 500,
    })
    await settle()
    acknowledge()
    const replies = await gathered
    expect(replies.map((reply) => reply.senderDID).sort()).toEqual(['bob', 'carol'])
  })

  test('request receives its reply', async () => {
    const { hub, acknowledge } = createSlowHub('alice')
    const alice = makePeer({ hub, localDID: 'alice' })
    makePeer({ hub, localDID: 'bob' })
    await settle()
    const requested = alice.protocol('chat').request('chat/echo', { param: {}, timeoutMs: 500 })
    await settle()
    acknowledge()
    await expect(requested).resolves.toBe('hello from bob')
  })

  test('calls that end while waiting are never sent', async () => {
    const { hub, acknowledge } = createSlowHub('alice')
    const alice = makePeer({ hub, localDID: 'alice' })
    makePeer({ hub, localDID: 'bob' })
    await settle()
    const controller = new AbortController()
    const surface = alice.protocol('chat')
    const aborted = surface.gather('chat/echo', { param: {}, signal: controller.signal })
    const expired = surface.gather('chat/echo', { param: {}, timeoutMs: 20 })
    const requested = surface.request('chat/echo', { param: {}, timeoutMs: 20 })
    const timedOut = expect(requested).rejects.toThrow('timed out after 20ms')
    await settle()
    controller.abort()
    expect(await aborted).toEqual([])
    expect(await expired).toEqual([])
    await timedOut
    acknowledge()
    await settle()
    expect(hub.published).toEqual([])
  })

  test('events are sent without waiting', async () => {
    const { hub } = createSlowHub('alice')
    let changes = 0
    const alice = makePeer({ hub, localDID: 'alice' })
    makePeer({
      hub,
      localDID: 'bob',
      onChanged: () => {
        changes += 1
      },
    })
    await settle()
    await alice.protocol('chat').dispatch('chat/changed', { data: {} })
    await settle()
    expect(changes).toBe(1)
  })
})
