import type { ProtocolDefinition } from '@enkaku/protocol'
import { describe, expect, test } from 'vitest'

import type { GroupCrypto } from '../src/crypto.js'
import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'

const flush = () => new Promise((r) => setTimeout(r, 30))

const chat = {
  'chat/changed': { type: 'event', data: { type: 'object' } },
  'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

type Protocols = { chat: typeof chat }

function makePeer(
  hub: FakeHub,
  localDID: string,
  handlers: Record<string, unknown>,
  crypto: GroupCrypto = createFakeCrypto({ epoch: 1, localDID }),
) {
  return createGroupPeer<Protocols>({
    hub,
    crypto,
    localDID,
    protocols: { chat },
    handlers: { chat: handlers } as never,
  })
}

function senderStrippingCrypto(localDID: string): GroupCrypto {
  const inner = createFakeCrypto({ epoch: 1, localDID })
  return {
    ...inner,
    unwrap: async ({ bytes }) => {
      const { payload } = await inner.unwrap({ bytes })
      return { payload } as unknown as { payload: Uint8Array; senderDID: string; epoch: number }
    },
  }
}

describe('app lane refuses a frame it cannot attribute', () => {
  test('an event whose open recovered no sender is not delivered', async () => {
    const hub = new FakeHub()
    const seen: Array<unknown> = []
    const alice = makePeer(
      hub,
      'alice',
      { 'chat/changed': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      senderStrippingCrypto('alice'),
    )
    const bob = makePeer(hub, 'bob', {})
    await flush()

    await bob.protocol('chat').dispatch('chat/changed', { data: { text: 'hi' } })
    await flush()

    expect(seen).toEqual([])

    await alice.dispose()
    await bob.dispose()
  })

  test('the same event IS delivered when the open keeps the sender', async () => {
    const hub = new FakeHub()
    const seen: Array<unknown> = []
    const alice = makePeer(hub, 'alice', {
      'chat/changed': (ctx: { data: unknown }) => void seen.push(ctx.data),
    })
    const bob = makePeer(hub, 'bob', {})
    await flush()

    await bob.protocol('chat').dispatch('chat/changed', { data: { text: 'hi' } })
    await flush()

    expect(seen).toEqual([{ text: 'hi' }])

    await alice.dispose()
    await bob.dispose()
  })
})
