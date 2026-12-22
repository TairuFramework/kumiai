import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { createCapability, createRevocationRecord } from '@kokuin/capability'
import { randomIdentity, stringifyToken } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createServer, definePlugin, pluginName } from '@sozai/http-server'
import {
  ACCESS_GRANTS,
  ACCESS_REVOCATION,
  accessGrantsPlugin,
  accessRevocationPlugin,
} from '@teikyo/access'
import { hozonDBPlugin } from '@teikyo/hozon'
import { afterEach, describe, expect, test } from 'vitest'

import { hubPlugin, KUMIAI_HUB } from '../src/plugin.js'
import { type CreateHubServerParams, composeHubServer } from '../src/server.js'
import { deviceIdentity } from './fixtures/device.js'

const TOPIC = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE'
const PAYLOAD = 'aGVsbG8='
const accessDenied = {
  typ: 'error',
  code: 'EK04',
  data: { reason: 'ACCESS_DENIED' },
  msg: 'Access denied',
}
const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
})

async function start(params: CreateHubServerParams) {
  const composition = await composeHubServer({ port: 0, hostname: '127.0.0.1', ...params })
  cleanups.push(() => composition.server.dispose())
  await composition.server.listen()
  return composition
}

function connect(url: string, serverID: string) {
  const identity = randomIdentity()
  const transport = new ClientTransport<HubProtocol>({ url: `${url}/hub` })
  const client = new Client<HubProtocol>({ transport, identity, serverID })
  cleanups.push(async () => {
    await client.dispose()
    await transport.dispose()
  })
  return { client, identity }
}

describe('hub HTTP server', () => {
  test('forwards invocation, attribution and transport hooks', async () => {
    const identity = randomIdentity()
    const calls: Array<string> = []
    const writtenBytes: Array<number> = []
    let invocationMessage: unknown
    const { server } = await start({
      authorize: () => true,
      db: ':memory:',
      identity,
      onInvocation: (ctx) => {
        calls.push('invocation')
        invocationMessage = ctx.message
      },
      resolveAttribution: ({ message, senderDID }) => {
        expect(message).toBe(invocationMessage)
        calls.push('attribution')
        return { account: senderDID, actor: senderDID, via: 'direct' }
      },
      transport: {
        enforceSessionOwner: true,
        onFrameWritten: ({ bytes }) => {
          writtenBytes.push(bytes)
        },
      },
    })
    const { client } = connect(server.url, identity.id)
    await client.request('hub/v1/publish', { param: { topicID: TOPIC, payload: PAYLOAD } })
    expect(calls).toEqual(['invocation', 'attribution'])
    expect(writtenBytes.some((bytes) => bytes > 0)).toBe(true)
  })

  test('publishes and fetches over HTTP', async () => {
    const identity = randomIdentity()
    const { server } = await start({ authorize: () => true, db: ':memory:', identity })
    const { client } = connect(server.url, identity.id)
    await client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    const published = await client.request('hub/v1/publish', {
      param: { topicID: TOPIC, payload: PAYLOAD, retain: 'log' },
    })
    const fetched = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
    expect(fetched.messages).toMatchObject([{ sequenceID: published.sequenceID, payload: PAYLOAD }])
  })

  test.each([true, { cacheTTLMs: 0 }] as const)(
    'factory exposes access stores and accepts plugin options (%s)',
    async (grantOptions) => {
      const identity = await deviceIdentity()
      const { server, hub } = await start({
        authorize: () => true,
        db: ':memory:',
        identity,
        access: { grants: grantOptions, revocation: { requireJTI: false } },
      })
      const { client, identity: caller } = connect(server.url, identity.id)
      await expect(
        client.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
      ).rejects.toThrow('Access denied')
      const grants = hub.grants
      const revocation = hub.revocation
      if (grants == null || revocation == null) throw new Error('access stores unavailable')
      await grants.store.grant({ subject: caller.id, pattern: 'hub/*', createdBy: identity.id })
      await expect(
        client.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
      ).resolves.toEqual({ subscribed: true, generation: expect.any(String) })
      await grants.store.revoke({ subject: caller.id, pattern: 'hub/*', createdBy: identity.id })
      await expect(
        client.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
      ).rejects.toThrow('Access denied')
      const jti = crypto.randomUUID()
      const record = await createRevocationRecord({ signer: identity, jti: jti })
      await revocation.backend.add(record)
      expect(await revocation.backend.get({ jti: jti, issuer: identity.id })).toEqual(record)
      await grants.store.grant({ subject: identity.id, pattern: 'hub/*', createdBy: identity.id })
      const capability = await createCapability({
        signer: identity,
        payload: {
          sub: identity.id,
          aud: caller.id,
          act: '*',
          res: '*',
        },
      })
      const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
      cleanups.push(() => transport.dispose())
      await transport.write(
        await caller.signToken({
          payload: {
            typ: 'request',
            prc: 'hub/v1/subscribe',
            rid: 'optional-jti',
            prm: { topicID: TOPIC },
            aud: identity.id,
            sub: identity.id,
            cap: stringifyToken(capability),
            iat: Math.floor(Date.now() / 1000),
          } as const,
        }),
      )
      expect((await transport.read()).value?.payload).toMatchObject({
        typ: 'result',
        val: { subscribed: true },
      })
    },
  )

  test('factory applies the table prefix to hub and access tables', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'kumiai-http-prefix-'))
    cleanups.push(() => rm(directory, { recursive: true, force: true }))
    const database = join(directory, 'hub.sqlite')
    const { server } = await start({
      db: database,
      tablePrefix: 'isolated',
      identity: randomIdentity(),
      access: { grants: true, revocation: true },
    })
    const db = new DatabaseSync(database)
    try {
      const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all()
      const names = tables.map((row) => row.name)
      expect(names).toContain('isolated_hub_messages')
      expect(names).toContain('isolated_grants')
      expect(names).toContain('isolated_revocations')
      expect(names).not.toContain('hozon_hub_messages')
    } finally {
      db.close()
      await server.dispose()
    }
  })

  test('readiness reflects the database', async () => {
    const { server } = await start({ db: ':memory:', identity: randomIdentity() })
    const response = await fetch(`${server.url}/health/ready`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ checks: { 'hozon:db': true } })
  })

  test('denies clients without grants and allows them after a grant', async () => {
    const identity = randomIdentity()
    let grant: (() => Promise<unknown>) | undefined
    const probe = definePlugin({
      name: pluginName<void>()('test:grants'),
      dependsOn: [ACCESS_GRANTS],
      setup(ctx) {
        const { store } = ctx.use(ACCESS_GRANTS)
        grant = () => store.grant({ subject: caller.id, pattern: 'hub/*', createdBy: identity.id })
      },
    })
    const caller = randomIdentity()
    const server = await createServer({
      port: 0,
      hostname: '127.0.0.1',
      plugins: [
        hozonDBPlugin({ db: ':memory:' }),
        accessGrantsPlugin(),
        hubPlugin({ authorize: () => true, identity, access: { grants: true } }),
        probe,
      ],
    })
    cleanups.push(() => server.dispose())
    await server.listen()
    const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
    const client = new Client<HubProtocol>({ transport, identity: caller, serverID: identity.id })
    cleanups.push(async () => {
      await client.dispose()
      await transport.dispose()
    })
    await expect(client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })).rejects.toThrow(
      'Access denied',
    )
    if (grant == null) throw new Error('grant store unavailable')
    await grant()
    await expect(
      client.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
    ).resolves.toEqual({ subscribed: true, generation: expect.any(String) })
  })

  test('denies a revoked delegated capability', async () => {
    const identity = await deviceIdentity()
    const caller = randomIdentity()
    const jti = crypto.randomUUID()
    const capability = await createCapability({
      signer: identity,
      payload: {
        sub: identity.id,
        aud: caller.id,
        act: '*',
        res: '*',
        jti,
      },
    })
    const record = await createRevocationRecord({ signer: identity, jti: jti })
    const events: Array<unknown> = []
    let revoke: (() => Promise<void>) | undefined
    const probe = definePlugin({
      name: pluginName<void>()('test:revocation'),
      dependsOn: [ACCESS_REVOCATION, KUMIAI_HUB],
      setup(ctx) {
        const { backend } = ctx.use(ACCESS_REVOCATION)
        ctx.use(KUMIAI_HUB).server.events.on('handlerError', (event) => {
          events.push(event)
        })
        revoke = () => backend.add(record)
      },
    })
    const server = await createServer({
      port: 0,
      hostname: '127.0.0.1',
      plugins: [
        hozonDBPlugin({ db: ':memory:' }),
        accessRevocationPlugin(),
        hubPlugin({ authorize: () => true, identity, access: { revocation: true } }),
        probe,
      ],
    })
    cleanups.push(() => server.dispose())
    await server.listen()
    const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
    cleanups.push(() => transport.dispose())
    async function subscribe(rid: string) {
      const message = await caller.signToken({
        payload: {
          typ: 'request',
          prc: 'hub/v1/subscribe',
          rid,
          prm: { topicID: TOPIC },
          aud: identity.id,
          sub: identity.id,
          cap: stringifyToken(capability),
          iat: Math.floor(Date.now() / 1000),
        } as const,
      })
      await transport.write(message)
      return (await transport.read()).value?.payload
    }
    expect(await subscribe('before')).toMatchObject({
      typ: 'result',
      val: { subscribed: true },
    })
    if (revoke == null) throw new Error('revocation backend unavailable')
    await revoke()
    expect(await subscribe('after')).toMatchObject(accessDenied)
    expect(events).toHaveLength(1)
    expect(events[0]).toMatchObject({
      category: 'auth',
      error: { cause: { message: expect.stringMatching(/revoked/i) } },
    })
  })

  test('composeHubServer composes grant and revocation plugins', async () => {
    const identity = await deviceIdentity()
    const { server, hub } = await start({
      db: ':memory:',
      identity,
      access: { grants: true, revocation: true },
    })
    const { client } = connect(server.url, identity.id)
    await expect(client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })).rejects.toThrow(
      'Access denied',
    )
    const caller = randomIdentity()
    const capability = await createCapability({
      signer: identity,
      payload: {
        sub: identity.id,
        aud: caller.id,
        act: '*',
        res: '*',
      },
    })
    const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/hub` })
    cleanups.push(() => transport.dispose())
    const event = hub.server.events.once('handlerError')
    await transport.write(
      await caller.signToken({
        payload: {
          typ: 'request',
          prc: 'hub/v1/subscribe',
          rid: 'missing-jti',
          prm: { topicID: TOPIC },
          aud: identity.id,
          sub: identity.id,
          cap: stringifyToken(capability),
          iat: Math.floor(Date.now() / 1000),
        } as const,
      }),
    )
    expect((await transport.read()).value?.payload).toMatchObject(accessDenied)
    expect(await event).toMatchObject({
      category: 'auth',
      error: { cause: { message: expect.stringContaining('without jti') } },
    })
  })

  test('supports a custom path and configurable HTTP rate limiting', async () => {
    const identity = randomIdentity()
    const { server } = await start({
      authorize: () => true,
      db: ':memory:',
      identity,
      path: '/custom-hub',
      rateLimit: { windowMs: 60_000, limit: 1 },
    })
    const transport = new ClientTransport<HubProtocol>({ url: `${server.url}/custom-hub` })
    const client = new Client<HubProtocol>({
      transport,
      identity: randomIdentity(),
      serverID: identity.id,
    })
    cleanups.push(async () => {
      await client.dispose()
      await transport.dispose()
    })
    await expect(
      client.request('hub/v1/subscribe', { param: { topicID: TOPIC } }),
    ).resolves.toEqual({ subscribed: true, generation: expect.any(String) })
    const limited = await fetch(`${server.url}/custom-hub`, { method: 'POST' })
    expect(limited.status).toBe(429)
    expect(limited.headers.get('Retry-After')).not.toBeNull()
    expect((await fetch(`${server.url}/health/ready`)).status).toBe(200)
  })

  test('disables HTTP rate limiting when false', async () => {
    const { server } = await start({ db: ':memory:', identity: randomIdentity(), rateLimit: false })
    const response = await fetch(`${server.url}/missing`)
    expect(response.status).toBe(404)
    expect(response.headers.get('RateLimit')).toBeNull()
  })

  test('rejects caller access rules overlapping the gated hub patterns', async () => {
    await expect(
      composeHubServer({
        db: ':memory:',
        identity: randomIdentity(),
        access: { grants: true },
        accessRules: { 'hub/v1/publish': { allow: true } },
      }),
    ).rejects.toThrow(/overlaps/)
  })

  test('shuts down gracefully with subscribed clients', async () => {
    const identity = randomIdentity()
    let disposed: Promise<void> | undefined
    let completed = false
    const probe = definePlugin({
      name: pluginName<void>()('test:hub'),
      dependsOn: [KUMIAI_HUB],
      setup(ctx) {
        disposed = ctx.use(KUMIAI_HUB).server.disposed.then(() => {
          completed = true
        })
      },
    })
    const server = await createServer({
      port: 0,
      hostname: '127.0.0.1',
      graceMs: 1_000,
      plugins: [
        hozonDBPlugin({ db: ':memory:' }),
        hubPlugin({ authorize: () => true, identity }),
        probe,
      ],
    })
    cleanups.push(() => server.dispose())
    await server.listen()
    const { client } = connect(server.url, identity.id)
    await client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
    const channel = client.createChannel('hub/v1/receive', { param: {} })
    void channel.catch(() => {})
    const reader = channel.readable.getReader()
    const { client: publisher } = connect(server.url, identity.id)
    await publisher.request('hub/v1/publish', { param: { topicID: TOPIC, payload: PAYLOAD } })
    expect((await reader.read()).value?.payload).toBe(PAYLOAD)
    await server.dispose()
    expect(completed).toBe(true)
    await disposed
    expect(server.shutdownReport?.forced).toBe(false)
    expect(server.shutdownReport?.hooks).toContainEqual({
      plugin: 'kumiai:hub',
      phase: 'close',
      outcome: 'completed',
    })
  })
})
