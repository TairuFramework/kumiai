import { describe, expect, test } from 'vitest'

import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

const flush = () => new Promise((r) => setTimeout(r, 50))

describe('the app lane opens each live frame once', () => {
  test('one published frame costs the receiver exactly one unwrap', async () => {
    const hub = new DurableFakeHub()
    const recoverySecret = new Uint8Array(32).fill(0x51)
    const seen: Array<unknown> = []

    const base = createFakeCrypto({ epoch: 1, localDID: 'bob' })
    const opens: Array<number> = []
    const counting: FakeCrypto = {
      ...base,
      unwrap: ({ bytes }) => {
        opens.push(bytes.length)
        return base.unwrap({ bytes })
      },
    }

    const alice = makeMLSPeer({ hub, localDID: 'alice', recoverySecret, options: { epoch: 1 } })
    const bob = makeMLSPeer({
      hub,
      localDID: 'bob',
      recoverySecret,
      options: {
        epoch: 1,
        crypto: counting,
        handlers: { 'chat/posted': (ctx: { data: unknown }) => void seen.push(ctx.data) },
      },
    })
    await flush()

    await alice.peer.protocol('chat').dispatch('chat/posted', { data: { text: 'once' } })
    await flush()

    expect(seen).toEqual([{ text: 'once' }])
    expect(opens).toHaveLength(1)

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
