import { once } from 'node:events'
import { connect, createServer, type Socket } from 'node:net'
import { setTimeout as wait } from 'node:timers/promises'
import { Worker } from 'node:worker_threads'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import { checkHubConnection, createHubRegistry } from '@kumiai/device'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createRuntime, type Fetch } from '@sozai/runtime'
import { expect, type TestContext, test } from 'vitest'

import { startHub } from './fixtures/stream-hub.js'

type Link = { client: Socket; upstream: Socket; dead: boolean }

async function proxyTo(target: number, ctx: TestContext) {
  const live = new Set<Link>()
  const server = createServer((client) => {
    const upstream = connect(target, '127.0.0.1')
    const link = { client, upstream, dead: false }
    live.add(link)
    client.on('data', (data) => {
      if (!link.dead) upstream.write(data)
    })
    upstream.on('data', (data) => {
      if (!link.dead) client.write(data)
    })
    client.on('close', () => {
      live.delete(link)
      upstream.destroy()
    })
    upstream.on('close', () => {
      if (!link.dead) client.destroy()
    })
    client.on('error', () => {})
    upstream.on('error', () => {})
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  if (address == null || typeof address === 'string') throw new Error('no port')
  return {
    port: address.port,
    kill: async () => {
      await ctx.expect.poll(() => live.size).toBe(1)
      for (const link of live) {
        link.dead = true
        link.upstream.destroy()
      }
      // Let bytes already forwarded to the client drain before the wake.
      await wait(100)
    },
    close: () => {
      for (const link of live) {
        link.client.destroy()
        link.upstream.destroy()
      }
      server.close()
    },
  }
}

async function workerHub() {
  const worker = new Worker(new URL('./fixtures/stream-hub.ts', import.meta.url), {
    workerData: { streamHub: true },
  })
  const [server] = await once(worker, 'message')
  const { url, serverID } = server as { url: string; serverID: string }
  return { url, serverID, dispose: () => worker.terminate() }
}

type Options = { heartbeatIntervalMs?: number; authenticated?: boolean; worker?: boolean }

async function setup(ctx: TestContext, options: Options = {}) {
  const server = options.worker
    ? await workerHub()
    : await startHub(options.heartbeatIntervalMs ?? 100)
  const proxy = await proxyTo(Number(new URL(server.url).port), ctx)
  let offset = 0
  const alice = randomIdentity()
  const bob = randomIdentity()
  const topicID = Buffer.alloc(32, 7).toString('base64url')
  let opens = 0
  let hold = false
  const held = Promise.withResolvers<void>()
  const release = Promise.withResolvers<void>()
  const fetch: Fetch = async (url, init) => {
    const headers = new Headers(init?.headers)
    if (headers.get('accept') === 'text/event-stream') opens++
    else headers.set('connection', 'close')
    const response = await globalThis.fetch(url, { ...init, headers })
    if (hold) {
      hold = false
      held.resolve()
      await release.promise
    }
    return response
  }
  const open = (identity: typeof alice, hubURL: string, fetch?: Fetch) => {
    const runtime = createRuntime({ fetch, now: () => Date.now() + offset })
    const createTransport = () => new ClientTransport<HubProtocol>({ url: hubURL, runtime })
    const params = { hubURL, localDID: identity.id, runtime }
    const registry = createHubRegistry()
    if (options.authenticated) {
      return registry.acquire({
        ...params,
        authenticatedHub: { identity, getHubDID: () => server.serverID, createTransport },
      })
    }
    return registry.acquire({
      ...params,
      createClient: () =>
        new Client<HubProtocol>({
          identity,
          transport: createTransport(),
          serverID: server.serverID,
        }),
    })
  }
  const direct = new URL('/relay', server.url).href
  const a = open(alice, options.worker ? direct : `http://127.0.0.1:${proxy.port}/relay`, fetch)
  const b = open(bob, direct)
  ctx.onTestFinished(async () => {
    release.resolve()
    proxy.close()
    await Promise.all([a.dispose(), b.dispose()])
    await server.dispose()
  })
  await a.subscribe({ subscriberDID: alice.id, topicID })
  const messages = a.receive({ subscriberDID: alice.id })[Symbol.asyncIterator]()
  const send = (text: string) =>
    b.publish({ senderDID: bob.id, topicID, payload: new TextEncoder().encode(text) })
  const read = async () => new TextDecoder().decode((await messages.next()).value.payload)
  await send('before')
  expect(await read()).toBe('before')
  const owner = new AbortController()
  return {
    owner,
    stepBack: () => {
      offset -= 10_000
    },
    kill: proxy.kill,
    send,
    read,
    opens: () => opens,
    check: (signal = owner.signal) => checkHubConnection(a, signal),
    stallInfo: () => {
      hold = true
    },
    holdCall: async () => {
      hold = true
      const call = a.info?.()
      void call?.catch(() => {})
      await held.promise
      return () => {
        release.resolve()
        return call
      }
    },
  }
}

test.concurrent.for([
  { age: 0, authenticated: false },
  { age: 2500, authenticated: false },
  { age: 0, authenticated: true },
])(
  'recovers a stream lost $age ms before checking (authenticated=$authenticated)',
  async ({ age, authenticated }, ctx) => {
    const hub = await setup(ctx, { authenticated })
    await hub.kill()
    await wait(age)
    const start = performance.now()
    await hub.check()
    expect(performance.now() - start).toBeLessThan(2000)
    await hub.send('during')
    await ctx.expect.poll(hub.opens, { timeout: 8000 }).toBe(2)
    // The unacknowledged first frame can be replayed on the new stream.
    const next = await hub.read()
    expect(next === 'before' ? await hub.read() : next).toBe('during')
  },
)

test.concurrent('idle heartbeats preserve an in-flight call', async (ctx) => {
  const hub = await setup(ctx)
  const finish = await hub.holdCall()
  await hub.check()
  await wait(5500)
  expect(hub.opens()).toBe(1)
  await expect(finish()).resolves.toHaveProperty('storeID')
})

test.concurrent('a second check needs activity after that check', async (ctx) => {
  const hub = await setup(ctx)
  await hub.check()
  await wait(400)
  await hub.kill()
  await hub.check(new AbortController().signal)
  hub.owner.abort()
  await ctx.expect.poll(hub.opens, { timeout: 8000 }).toBe(2)
})

test.concurrent.for(['disabled', 'aborted'])(
  'leaves the stream alone when %s',
  async (mode, ctx) => {
    const hub = await setup(ctx, { heartbeatIntervalMs: mode === 'disabled' ? 0 : 100 })
    await hub.kill()
    await hub.check()
    if (mode === 'aborted') hub.owner.abort()
    await wait(5500)
    expect(hub.opens()).toBe(1)
  },
)

test.concurrent('an info timeout and a silent stream replace the connection once', async (ctx) => {
  const hub = await setup(ctx)
  await hub.kill()
  const start = performance.now()
  hub.stallInfo()
  await hub.check()
  await ctx.expect.poll(hub.opens, { timeout: 5000 }).toBe(2)
  await wait(6000 - (performance.now() - start))
  expect(hub.opens()).toBe(2)
})

test.concurrent('heartbeats count when the clock moves back during a check', async (ctx) => {
  const hub = await setup(ctx)
  await hub.check()
  hub.stepBack()
  await wait(5500)
  expect(hub.opens()).toBe(1)
})

test.concurrent('a clock step before a check allows a full heartbeat window', async (ctx) => {
  const hub = await setup(ctx)
  await hub.kill()
  hub.stepBack()
  await hub.check()
  await wait(4000)
  expect(hub.opens()).toBe(1)
  await ctx.expect.poll(hub.opens, { timeout: 5000 }).toBe(2)
})

test('a late timer lets buffered heartbeats reach the client', async (ctx) => {
  const hub = await setup(ctx, { worker: true })
  await hub.check()
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 6500)
  await wait(3500)
  expect(hub.opens()).toBe(1)
})
