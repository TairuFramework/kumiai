import { randomIdentity } from '@kokuin/token'
import { createHub } from '@kumiai/hub-server'
import type { HTTPServer } from '@sozai/http-server'
import { createServer, definePlugin, pluginName } from '@sozai/http-server'
import { hozonDBPlugin } from '@teikyo/hozon'
import { expect, test, vi } from 'vitest'

import { hubPlugin, KUMIAI_HUB } from '../src/plugin.js'
import { composeHubServer, createHubServer } from '../src/server.js'

test('handles hub disposal rejection during shutdown and reports it at close', async () => {
  const failure = new Error('hub disposal failed')
  const hubFactory = vi.fn((params: Parameters<typeof createHub>[0]) => {
    const hub = createHub(params)
    const dispose = hub.dispose
    vi.spyOn(hub, 'dispose').mockImplementation(async () => {
      await dispose()
      throw failure
    })
    return hub
  })
  const unhandled: Array<unknown> = []
  const listener = (reason: unknown) => {
    unhandled.push(reason)
  }
  process.on('unhandledRejection', listener)
  const drain = definePlugin({
    name: pluginName<void>()('test:drain'),
    setup(ctx) {
      ctx.onShutdown(async () => {
        // Keep the shutdown phase open past Node's unhandled-rejection checkpoint.
        await new Promise<void>((resolve) => setImmediate(resolve))
        await new Promise<void>((resolve) => setImmediate(resolve))
      })
    },
  })
  const server = await createServer({
    plugins: [
      hozonDBPlugin({ db: ':memory:' }),
      hubPlugin({ identity: randomIdentity(), hubFactory }),
      drain,
    ],
  })
  try {
    await server.dispose()
    expect(unhandled).toEqual([])
    expect(server.shutdownReport?.hooks).toContainEqual({
      plugin: 'kumiai:hub',
      phase: 'close',
      outcome: 'failed',
    })
  } finally {
    await server.dispose()
    process.off('unhandledRejection', listener)
  }
})

test('keeps HTTP server and hub options at their own factory boundaries', async () => {
  const identity = randomIdentity()
  const signal = new AbortController().signal
  const serverFactory = vi.fn(createServer)
  const hubFactory = vi.fn(createHub)
  const { server } = await composeHubServer({
    db: ':memory:',
    serverFactory,
    hubFactory,
    rateLimit: false,
    identity,
    path: '/custom',
    purge: false,
    port: 0,
    hostname: '127.0.0.1',
    graceMs: 1234,
    closeHookTimeoutMs: 2345,
    trustProxy: false,
    health: { readyPath: '/ready' },
    signal,
    limits: { bodyBytes: 1000, requestTimeoutMs: 2000, cleanupTimeoutMs: 3000 },
  })
  try {
    const httpParams = serverFactory.mock.calls[0]?.[0]
    expect(httpParams).toMatchObject({
      port: 0,
      hostname: '127.0.0.1',
      graceMs: 1234,
      closeHookTimeoutMs: 2345,
      trustProxy: false,
      health: { readyPath: '/ready' },
      signal,
    })
    expect(httpParams?.limits).toEqual({ bodyBytes: 1000, requestTimeoutMs: 2000 })
    for (const key of [
      'identity',
      'path',
      'purge',
      'db',
      'rateLimit',
      'access',
      'store',
      'transport',
      'serverFactory',
      'hubFactory',
    ]) {
      expect(httpParams).not.toHaveProperty(key)
    }
    const hubParams = hubFactory.mock.calls[0]?.[0]
    expect(hubParams).toMatchObject({ identity, purge: false })
    expect(hubParams?.limits).toEqual({ cleanupTimeoutMs: 3000 })
    for (const key of [
      'db',
      'rateLimit',
      'port',
      'hostname',
      'graceMs',
      'closeHookTimeoutMs',
      'trustProxy',
      'health',
      'signal',
      'logger',
      'tracer',
      'plugins',
      'serverFactory',
      'hubFactory',
    ]) {
      expect(hubParams).not.toHaveProperty(key)
    }
  } finally {
    await server.dispose()
  }
})

test('composes a frozen HTTP server with the hub handle', async () => {
  let supplied: HTTPServer | undefined
  let pluginHub: unknown
  const serverFactory = async (params: Parameters<typeof createServer>[0]) => {
    supplied = await createServer(params)
    Object.freeze(supplied)
    return supplied
  }
  try {
    const composition = await composeHubServer({
      db: ':memory:',
      serverFactory,
      identity: randomIdentity(),
      rateLimit: false,
      plugins: [
        definePlugin({
          name: pluginName<void>()('test:hub-observer'),
          dependsOn: [KUMIAI_HUB],
          setup(ctx) {
            pluginHub = ctx.use(KUMIAI_HUB)
          },
        }),
      ],
    })
    expect(composition.server).toBe(supplied)
    expect(composition.hub).toBe(pluginHub)
    expect(supplied).not.toHaveProperty('hub')
    const response = await composition.server.app.fetch(
      new Request('http://localhost/hub', { method: 'OPTIONS' }),
    )
    expect(response.status).toBe(204)
  } finally {
    await supplied?.dispose()
  }
})

test('deprecated createHubServer still returns the server with the hub assigned', async () => {
  let pluginHub: unknown
  const server = await createHubServer({
    db: ':memory:',
    identity: randomIdentity(),
    rateLimit: false,
    plugins: [
      definePlugin({
        name: pluginName<void>()('test:hub-observer'),
        dependsOn: [KUMIAI_HUB],
        setup(ctx) {
          pluginHub = ctx.use(KUMIAI_HUB)
        },
      }),
    ],
  })
  try {
    expect(server.hub).toBe(pluginHub)
    const response = await server.app.fetch(
      new Request('http://localhost/hub', { method: 'OPTIONS' }),
    )
    expect(response.status).toBe(204)
  } finally {
    await server.dispose()
  }
})
