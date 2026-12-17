import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test } from 'vitest'

import { type AppAAD, decodeAppAAD } from '../src/app-aad.js'
import type { GroupCryptoUnwrapParams, GroupCryptoWrapParams } from '../src/crypto.js'
import { createGroupPeer } from '../src/peer.js'
import { defineGroupProtocol } from '../src/protocol.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const room = defineGroupProtocol({
  'room/posted': { type: 'event', retain: 'log', data: { type: 'object' } },
  'room/typing': { type: 'event', data: { type: 'object' } },
  'room/double': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
})

type Protocols = { room: typeof room }
type Aad = AppAAD | null

type PeerParams = {
  hub: FakeHub
  localDID: string
  handlers: Record<string, unknown>
}

function peer({ hub, localDID, handlers }: PeerParams) {
  const base = createFakeCrypto({ epoch: 1, localDID })
  const sealed: Array<Aad> = []
  const opened: Array<Aad> = []
  const crypto = {
    ...base,
    wrap: ({ bytes, ...opts }: GroupCryptoWrapParams) => {
      sealed.push(decodeAppAAD(opts?.aad ?? new Uint8Array()))
      return base.wrap({ bytes, ...opts })
    },
    unwrap: ({ bytes, ...opts }: GroupCryptoUnwrapParams) => {
      opened.push(decodeAppAAD(opts?.expectedAAD ?? new Uint8Array()))
      return base.unwrap({ bytes, ...opts })
    },
  }
  return {
    peer: createGroupPeer<Protocols>({
      logSource: 'loopback:test',
      hub,
      crypto,
      localDID,
      protocols: { room },
      handlers: { room: handlers } as never,
    }),
    sealed,
    opened,
  }
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 40))

describe('versioned AAD through app and directed lanes', () => {
  test('publisher intent, live and retained opens, and directed requests/replies agree', async () => {
    const hub = new FakeHub()
    const seen: Array<string> = []
    const alice = peer({ hub, localDID: 'alice', handlers: {} })
    const bob = peer({
      hub,
      localDID: 'bob',
      handlers: {
        'room/posted': () => seen.push('posted'),
        'room/typing': () => seen.push('typing'),
        'room/double': (ctx: { param: { n: number } }) => ({ n: ctx.param.n * 2 }),
      },
    })
    await flush()

    await alice.peer.protocol('room').dispatch('room/posted', { data: {} })
    await alice.peer.protocol('room').dispatch('room/typing', { data: {} })
    const directed = await alice.peer.protocol('room').to('bob')
    expect(await directed.request('room/double', { param: { n: 21 } })).toEqual({ n: 42 })
    await flush()

    expect(seen).toEqual(['posted', 'typing'])
    expect(alice.sealed).toContainEqual(expect.objectContaining({ intent: 'log' }))
    expect(alice.sealed.filter((aad) => aad?.intent === 'ephemeral').length).toBeGreaterThanOrEqual(
      2,
    )
    expect(bob.sealed).toContainEqual(expect.objectContaining({ intent: 'ephemeral' }))
    expect(bob.opened).toContainEqual(expect.objectContaining({ intent: 'log' }))
    expect(bob.opened.filter((aad) => aad?.intent === 'ephemeral').length).toBeGreaterThanOrEqual(2)
    expect(alice.opened).toContainEqual(expect.objectContaining({ intent: 'ephemeral' }))
    expect([...alice.sealed, ...bob.sealed, ...alice.opened, ...bob.opened]).not.toContain(null)
    for (const aad of alice.sealed) {
      expect(bob.opened).toContainEqual(aad)
    }

    await alice.peer.dispose()
    await bob.peer.dispose()
  })
})
