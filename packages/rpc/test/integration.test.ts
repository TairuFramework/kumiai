import type { ProtocolDefinition } from '@enkaku/protocol'
import { FakeHub } from '@kumiai/rpc-testing'
import { describe, expect, test, vi } from 'vitest'

import { createGroupPeer } from '../src/index.js'
import { createFakeCrypto } from './fixtures/fake-crypto.js'

const flush = () => new Promise((r) => setTimeout(r, 40))

const app = {
  'app/ping': { type: 'event', data: { type: 'object' } },
  'app/who': { type: 'request', param: { type: 'object' }, result: { type: 'object' } },
  'app/feed': {
    type: 'stream',
    param: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'object' },
  },
  'app/sync': {
    type: 'channel',
    param: { type: 'object' },
    send: { type: 'object' },
    receive: { type: 'object' },
    result: { type: 'object' },
  },
} as const satisfies ProtocolDefinition

type Protocols = { app: typeof app }

type PeerParams = {
  hub: FakeHub
  localDID: string
  handlers: Record<string, unknown>
}

function peer({ hub, localDID, handlers }: PeerParams) {
  return createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto: createFakeCrypto({ epoch: 1, localDID }),
    localDID,
    protocols: { app },
    handlers: { app: handlers } as never,
  })
}

describe('group-rpc end-to-end (3 members over one hub)', () => {
  test('bus, anycast, gather, and directed request/stream/channel all work', async () => {
    const hub = new FakeHub()
    const pings: Array<unknown> = []

    const alice = peer({ hub, localDID: 'alice', handlers: {} })
    const bobHandlers = {
      'app/ping': (ctx: { data: unknown }) => void pings.push(ctx.data),
      'app/who': () => ({ id: 'bob' }),
      'app/feed': async (ctx: {
        param: { count: number }
        signal: AbortSignal
        message: unknown
        writable: WritableStream<{ i: number }>
      }) => {
        const writer = ctx.writable.getWriter()
        for (let i = 0; i < ctx.param.count; i++) await writer.write({ i })
        await writer.close()
        return { done: true }
      },
      'app/sync': async (ctx: {
        param: Record<string, unknown>
        signal: AbortSignal
        message: unknown
        readable: ReadableStream<{ n: number }>
        writable: WritableStream<{ doubled: number }>
      }) => {
        const reader = ctx.readable.getReader()
        const writer = ctx.writable.getWriter()
        while (true) {
          const { done, value } = await reader.read()
          if (done) break
          await writer.write({ doubled: value.n * 2 })
        }
        await writer.close()
        return { ok: true }
      },
    }
    peer({ hub, localDID: 'bob', handlers: bobHandlers })
    peer({
      hub,
      localDID: 'carol',
      handlers: {
        'app/ping': (ctx: { data: unknown }) => void pings.push(ctx.data),
        'app/who': () => ({ id: 'carol' }),
      },
    })
    await flush()

    await alice.protocol('app').dispatch('app/ping', { data: { seq: 1 } })
    await flush()
    expect(pings).toHaveLength(2)

    const who = await alice.protocol('app').request('app/who', { param: {}, timeoutMs: 500 })
    expect((who as { id: string }).id).toMatch(/bob|carol/)

    const all = await alice.protocol('app').gather('app/who', { param: {}, timeoutMs: 300 })
    expect(all.map((r) => (r.value as { id: string }).id).sort()).toEqual(['bob', 'carol'])

    const stream = (await alice.protocol('app').to('bob')).createStream('app/feed', {
      param: { count: 3 },
    })
    const got: Array<number> = []
    const reader = stream.readable.getReader()
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      got.push((value as { i: number }).i)
    }
    expect(got).toEqual([0, 1, 2])

    const channel = (await alice.protocol('app').to('bob')).createChannel('app/sync', {
      param: {},
    })
    await channel.send({ n: 5 })
    const back = await channel.readable.getReader().read()
    expect((back.value as { doubled: number }).doubled).toBe(10)
    channel.close()
    await channel.catch(() => {})

    await alice.dispose()
  })
})

test('directed calls get a fresh session after a failed reply', async () => {
  const hub = new FakeHub()
  const alice = peer({ hub, localDID: 'alice', handlers: {} })
  const bob = peer({ hub, localDID: 'bob', handlers: { 'app/who': () => ({ id: 'bob' }) } })
  try {
    await bob.protocol('app').to('alice')
    const appPeer = alice.protocol('app')
    const first = await appPeer.to('bob')
    const publish = hub.publish.bind(hub)
    let fail = true
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (fail && params.senderDID === 'bob') {
        fail = false
        throw new Error('offline')
      }
      return publish(params)
    })
    await expect(first.request('app/who', { param: {} })).rejects.toBe('TransportDisposed')
    const fresh = await appPeer.to('bob')
    expect(fresh).not.toBe(first)
    expect(await fresh.request('app/who', { param: {} })).toEqual({ id: 'bob' })
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
  }
})
