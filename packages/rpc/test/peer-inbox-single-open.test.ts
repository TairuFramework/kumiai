import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const chat = {
  'chat/changed': { type: 'event', data: { type: 'object' } },
  'chat/double': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

type Protocols = { chat: typeof chat }

function countingCrypto(base: FakeCrypto): { crypto: FakeCrypto; opens: Array<string> } {
  const opens: Array<string> = []
  const crypto: FakeCrypto = {
    ...base,
    unwrap: ({ bytes }) => {
      opens.push(Buffer.from(bytes).toString('base64'))
      return base.unwrap({ bytes })
    },
  }
  return { crypto, opens }
}

type MakePeerParams = {
  hub: FakeHub
  localDID: string
  handlers: Record<string, unknown>
}

function makePeer({ hub, localDID, handlers }: MakePeerParams) {
  const { crypto, opens } = countingCrypto(createFakeCrypto({ epoch: 1, localDID }))
  const peer = createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto,
    localDID,
    protocols: { chat },
    handlers: { chat: handlers } as never,
  })
  return { peer, opens }
}

describe('the inbox lane opens each frame once', () => {
  test('a directed round trip costs each side exactly one unwrap per frame', async () => {
    const hub = new FakeHub()
    const alice = makePeer({ hub, localDID: 'alice', handlers: {} })
    const bob = makePeer({
      hub,
      localDID: 'bob',
      handlers: {
        'chat/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    await flush()

    const client = await alice.peer.protocol('chat').to('bob')
    const result = await client.request('chat/double', {
      param: { n: 21 },
    })
    expect(result).toEqual({ n: 42 })

    expect(alice.opens.length).toBeGreaterThan(0)
    expect(bob.opens.length).toBeGreaterThan(0)
    expect(new Set(alice.opens).size).toBe(alice.opens.length)
    expect(new Set(bob.opens).size).toBe(bob.opens.length)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })

  test('a second directed client on the same inbox does not double-open the first one’s replies', async () => {
    const hub = new FakeHub()
    const alice = makePeer({ hub, localDID: 'alice', handlers: {} })
    const bob = makePeer({
      hub,
      localDID: 'bob',
      handlers: {
        'chat/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    const carol = makePeer({
      hub,
      localDID: 'carol',
      handlers: {
        'chat/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 3 }),
      },
    })
    await flush()

    const bobClient = await alice.peer.protocol('chat').to('bob')
    const carolClient = await alice.peer.protocol('chat').to('carol')
    const [fromBob, fromCarol] = await Promise.all([
      bobClient.request('chat/double', { param: { n: 21 } }),
      carolClient.request('chat/double', { param: { n: 21 } }),
    ])
    expect(fromBob).toEqual({ n: 42 })
    expect(fromCarol).toEqual({ n: 63 })
    expect(new Set(alice.opens).size).toBe(alice.opens.length)

    await alice.peer.dispose()
    await bob.peer.dispose()
    await carol.peer.dispose()
  })
})
