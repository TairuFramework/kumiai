import type { ProtocolDefinition } from '@enkaku/protocol'
import type { MailboxHubEvent } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { EventEmitter } from '@sozai/event'
import { describe, expect, test, vi } from 'vitest'

import { createGroupPeer } from '../src/index.js'
import { createFakeCrypto, type FakeCrypto } from './fixtures/fake-crypto.js'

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
  crypto?: FakeCrypto
  handlers: Record<string, unknown>
}

function peer({ hub, localDID, handlers, crypto }: PeerParams) {
  return createGroupPeer<Protocols>({
    logSource: 'loopback:test',
    hub,
    crypto: crypto ?? createFakeCrypto({ epoch: 1, localDID }),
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
    await expect(first.request('app/who', { param: {} })).rejects.toMatchObject({
      reason: 'CONNECTION_LOST',
      message: 'Transport disposed',
    })
    const fresh = await appPeer.to('bob')
    expect(fresh).not.toBe(first)
    expect(await fresh.request('app/who', { param: {} })).toEqual({ id: 'bob' })
  } finally {
    await Promise.all([alice.dispose(), bob.dispose()])
  }
})

test('session end aborts both calls before the second publish drains', async () => {
  const hub = new FakeHub()
  const alice = peer({ hub, localDID: 'alice', handlers: {} })
  const reply = Promise.withResolvers<void>()
  const held = Promise.withResolvers<void>()
  const started = Promise.withResolvers<void>()
  const bob = peer({
    hub,
    localDID: 'bob',
    handlers: {
      'app/who': async () => {
        await reply.promise
        return { id: 'bob' }
      },
    },
  })
  try {
    await bob.protocol('app').to('alice')
    const appPeer = alice.protocol('app')
    const first = await appPeer.to('bob')
    const publish = hub.publish.bind(hub)
    let sent = 0
    let fail = true
    vi.spyOn(hub, 'publish').mockImplementation(async (params) => {
      if (params.senderDID === 'alice' && ++sent === 2) {
        started.resolve()
        await held.promise
      }
      if (params.senderDID === 'bob' && fail) {
        fail = false
        throw new Error('offline')
      }
      return publish(params)
    })
    const failures: Array<unknown> = []
    const request = () =>
      first.request('app/who', { param: {} }).catch((error: unknown) => failures.push(error))
    const pending = [request(), request()]
    await started.promise
    reply.resolve()
    await new Promise<void>((resolve) => setImmediate(resolve))
    const fresh = await appPeer.to('bob')
    expect.soft(fresh).not.toBe(first)
    expect(failures).toMatchObject([
      { reason: 'CONNECTION_LOST', message: 'Transport disposed' },
      { reason: 'CONNECTION_LOST', message: 'Transport disposed' },
    ])
    held.resolve()
    await Promise.all(pending)
    await first.disposed
    expect(await appPeer.to('bob')).toBe(fresh)
    expect(await fresh.request('app/who', { param: {} })).toEqual({ id: 'bob' })
  } finally {
    reply.resolve()
    held.resolve()
    await Promise.all([alice.dispose(), bob.dispose()])
  }
})

test.each([false, true])(
  'peer disposal cancels end watches (already waiting=%s)',
  async (waiting) => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    const events = new EventEmitter<{ status: MailboxHubEvent }>()
    const hub = Object.assign(new FakeHub(), { events })
    const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
    const wrap = vi.spyOn(crypto, 'wrap')
    const alice = peer({ hub, localDID: 'alice', crypto, handlers: {} })
    const bob = peer({ hub, localDID: 'bob', handlers: {} })
    try {
      const survivor = await bob.protocol('app').to('alice')
      const client = await alice.protocol('app').to('bob')
      const publish = vi.spyOn(hub, 'publish').mockRejectedValue(new Error('offline'))
      await survivor.dispose()
      await vi.advanceTimersByTimeAsync(0)
      const baseline = vi.getTimerCount()
      expect(events.listenerCount('status')).toBe(1)
      if (waiting) {
        await client.dispose()
        await vi.advanceTimersByTimeAsync(0)
        expect(events.listenerCount('status')).toBe(2)
      }
      wrap.mockClear()
      await alice.dispose()
      await vi.advanceTimersByTimeAsync(0)
      expect.soft(events.listenerCount('status')).toBe(1)
      expect.soft(vi.getTimerCount()).toBe(baseline)
      publish.mockClear()
      await events.emit('status', { type: 'connected' })
      await vi.advanceTimersByTimeAsync(0)
      expect(wrap).not.toHaveBeenCalled()
      expect(publish).toHaveBeenCalledTimes(1)
      expect(events.listenerCount('status')).toBe(0)
    } finally {
      await Promise.all([alice.dispose(), bob.dispose()])
      vi.useRealTimers()
    }
  },
)
