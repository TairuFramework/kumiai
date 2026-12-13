import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { createGroupPeer } from '../src/peer.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const chat = {
  'chat/echo': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
} as const satisfies ProtocolDefinition

type Protocols = { chat: typeof chat }

describe('to() is gated on readiness', () => {
  test('to() called before init resolves instead of throwing Unknown protocol', async () => {
    const hub = new FakeHub()
    const peer = createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto: createFakeCrypto({ epoch: 1, localDID: 'alice' }),
      localDID: 'alice',
      protocols: { chat },
      handlers: { chat: {} } as never,
    })

    const client = await peer.protocol('chat').to('bob')
    expect(client).toBeDefined()

    await peer.dispose()
  })
})
