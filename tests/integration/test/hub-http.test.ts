import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client, RequestError } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { PostgresAdapter } from '@hozon/postgres'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { createHubAddresses, createHubRegistry, discoverHubSource } from '@kumiai/device'
import { createHTTPHubClient, createHubLike } from '@kumiai/hub-client'
import { composeHubServer, type HubServerComposition } from '@kumiai/hub-http'
import { type HubProtocol, isVerifiableHubProcedure } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createRuntime } from '@sozai/runtime'
import { afterEach, beforeEach, describe, expect, inject, test, vi } from 'vitest'

import { deviceIdentity } from './fixtures/device.js'

const TOPIC_ID = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE'
const PAYLOAD = 'aGVsbG8='

declare module 'vitest' {
  // biome-ignore lint/style/useConsistentTypeDefinitions: module augmentation needs an interface.
  interface ProvidedContext {
    postgresURL: string | null
  }
}

type Backend = {
  name: 'node-sqlite' | 'postgres'
  createReopenable: () => Promise<() => HozonDB>
  cleanup: () => Promise<void>
}

function backends(): Array<Backend> {
  const opened: Array<HozonDB> = []
  const directories: Array<string> = []
  const track = (db: HozonDB) => {
    opened.push(db)
    return db
  }
  const sqlite: Backend = {
    name: 'node-sqlite',
    async createReopenable() {
      const directory = await mkdtemp(join(tmpdir(), 'kumiai-hub-http-'))
      directories.push(directory)
      const database = join(directory, 'hub.db')
      return () => track(new HozonDB({ adapter: new NodeSQLiteAdapter({ database }) }))
    },
    async cleanup() {
      await Promise.all(opened.splice(0).map((db) => db.close()))
      await Promise.all(
        directories.splice(0).map((directory) => rm(directory, { recursive: true, force: true })),
      )
    },
  }
  const url = inject('postgresURL')
  if (url == null) return [sqlite]
  const postgres: Backend = {
    name: 'postgres',
    async createReopenable() {
      const tablePrefix = `t${randomUUID().replaceAll('-', '').slice(0, 30)}`
      return () =>
        track(
          new HozonDB({
            adapter: new PostgresAdapter({ url, options: { onnotice: () => {} } }),
            tablePrefix,
          }),
        )
    },
    async cleanup() {
      await Promise.all(opened.splice(0).map((db) => db.close()))
    },
  }
  return [sqlite, postgres]
}

type RunningServer = {
  server: HubServerComposition['server']
}

type ConnectedClient = {
  client: Client<HubProtocol>
  transport: ClientTransport<HubProtocol>
}

const availableBackends = backends()
const postgresBackend = availableBackends.find(({ name }) => name === 'postgres')

function causeCodes(error: unknown): Array<unknown> {
  const codes: Array<unknown> = []
  let current: unknown = error
  while (current instanceof Error) {
    codes.push((current as { code?: unknown }).code)
    current = current.cause
  }
  return codes
}

describe.each(availableBackends)('hub HTTP deployment ($name)', (backend) => {
  const running: Array<RunningServer> = []
  const clients: Array<ConnectedClient> = []
  let open: () => HozonDB

  beforeEach(async () => {
    open = await backend.createReopenable()
  })

  afterEach(async () => {
    for (const { server } of running.splice(0).reverse()) await server.dispose()
    for (const { client, transport } of clients.splice(0).reverse()) {
      await client.dispose()
      await transport.dispose()
    }
    await backend.cleanup()
  })

  async function start({
    db,
    identity = randomIdentity(),
    authorize,
    signReply,
  }: {
    db: HozonDB
    identity?: OwnIdentity
    authorize?: AuthorizeHook
    signReply?: boolean
  }) {
    const { server } = await composeHubServer({
      authorize,
      db,
      identity,
      signReply,
      port: 0,
      hostname: '127.0.0.1',
      purge: false,
    })
    running.push({ server })
    await server.listen()
    return { server, identity }
  }

  type ConnectParams = {
    url: string
    serverID: string
    identity?: OwnIdentity
  }

  function connect({
    url,
    serverID,
    identity = randomIdentity(),
  }: ConnectParams): Client<HubProtocol> {
    const transport = new ClientTransport<HubProtocol>({ url: `${url}/hub` })
    const client = new Client<HubProtocol>({
      transport,
      identity,
      serverID,
    })
    clients.push({ client, transport })
    return client
  }

  async function fetchMessage(client: Client<HubProtocol>) {
    const fetched = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC_ID } })
    return fetched.messages.find((message) => message.payload === PAYLOAD)
  }

  test('the peer that loses a publish race rebuilds against the winning head', async () => {
    const { server, identity } = await start({ db: open(), authorize: () => true })
    const peer = () => connect({ url: server.url, serverID: identity.id })
    const peers = [peer(), peer()]
    await Promise.all(
      peers.map((client) => client.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })),
    )
    function publish(client: Client<HubProtocol>, expectedHead: string | null) {
      const payload = btoa(JSON.stringify({ parent: expectedHead, author: peers.indexOf(client) }))
      return client.request('hub/v1/publish', {
        param: { topicID: TOPIC_ID, payload, retain: 'log', expectedHead },
      })
    }
    const results = await Promise.allSettled(peers.map((client) => publish(client, null)))
    const winner = results.find((result) => result.status === 'fulfilled')
    const index = results.findIndex((result) => result.status === 'rejected')
    const loser = peers[index]
    const failure = results[index]
    if (!winner || !loser || failure?.status !== 'rejected')
      throw new Error('Expected one winning publish')
    expect(failure.reason).toBeInstanceOf(RequestError)
    expect(failure.reason).toMatchObject({ code: 'KM06', data: { reason: 'HEAD_MISMATCH' } })
    const fetchLog = () => loser.request('hub/v1/topic/fetch', { param: { topicID: TOPIC_ID } })
    const { messages } = await fetchLog()
    expect(messages.map((message) => message.sequenceID)).toEqual([winner.value.sequenceID])
    const head = messages.at(-1)
    if (!head) throw new Error('Missing winning head')
    const retry = await publish(loser, head.sequenceID)
    const log = await fetchLog()
    expect(log.messages.map((message) => message.sequenceID)).toEqual([
      head.sequenceID,
      retry.sequenceID,
    ])
    expect(JSON.parse(atob(log.messages[1]?.payload ?? ''))).toEqual({
      parent: head.sequenceID,
      author: index,
    })
  })

  test('a registry lease reaches an HTTP hub through a mapped private stored URL', async () => {
    const { server, identity } = await start({ db: open(), authorize: () => true, signReply: true })
    const storedURL = 'http://desktop.local:7439/'
    const addresses = createHubAddresses({
      allowPrivateHTTP: true,
      resolveHubURL: (url) => {
        expect(url).toBe(storedURL)
        return `${server.url}/hub`
      },
    })
    const device = randomIdentity()
    const httpClient = createHTTPHubClient({
      identity: device,
      verifyReply: isVerifiableHubProcedure,
    })
    const connectMapped = async () => {
      return httpClient(await addresses.dial(storedURL), {
        serverID: identity.id,
      })
    }
    const source = await discoverHubSource({ hubURL: storedURL, addresses, connect: connectMapped })
    expect(source.hubURL).toBe(storedURL)
    if (source.hubStoreID == null) throw new Error('Hub source has no store ID')
    const lease = createHubRegistry({ addresses }).acquire({
      hubURL: storedURL,
      localDID: device.id,
      runtime: createRuntime(),
      hubStoreID: source.hubStoreID,
      createClient: connectMapped,
    })
    try {
      await lease.subscribe({ subscriberDID: device.id, topicID: TOPIC_ID })
      await lease.publish({
        senderDID: device.id,
        topicID: TOPIC_ID,
        payload: new TextEncoder().encode('mapped'),
        retain: 'log',
      })
      const page = await lease.fetchTopic({ subscriberDID: device.id, topicID: TOPIC_ID })
      expect(page.messages).toHaveLength(1)
      expect(new TextDecoder().decode(page.messages[0]?.payload)).toBe('mapped')
    } finally {
      await lease.dispose()
    }
  })

  test('messages survive a server restart', async () => {
    const db1 = open()
    const { server: server1, identity } = await start({ db: db1, authorize: () => true })
    const sender = connect({ url: server1.url, serverID: identity.id })
    const recipientIdentity = randomIdentity()
    const recipient = connect({
      url: server1.url,
      serverID: identity.id,
      identity: recipientIdentity,
    })
    await sender.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    await recipient.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    await sender.request('hub/v1/publish', {
      param: { topicID: TOPIC_ID, payload: PAYLOAD, retain: 'log' },
    })

    await server1.dispose()
    await db1.close()
    const db2 = open()
    const { server: server2 } = await start({ db: db2, identity, authorize: () => true })
    const reconnectedRecipient = connect({
      url: server2.url,
      serverID: identity.id,
      identity: recipientIdentity,
    })
    await reconnectedRecipient.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    await expect(fetchMessage(reconnectedRecipient)).resolves.toMatchObject({ payload: PAYLOAD })
  })

  test('the same adapter receives after a restart changes the hub DID', async () => {
    const db = open()
    const { server: first, identity } = await start({ db, authorize: () => true })
    const url = first.url
    const replacement = randomIdentity()
    const device = randomIdentity()
    let audience = identity.id
    let repaired = 0
    let connections = 0
    const adapter = createHubLike({
      runtime: createRuntime(),
      localDID: device.id,
      createClient: () => connect({ url, serverID: audience, identity: device }),
      onAccessDenied: async () => {
        audience = replacement.id
        repaired++
        return true
      },
      backoffBaseMs: 10,
      backoffMaxMs: 100,
      backoffJitter: 0,
    })
    adapter.events?.on('status', (event) => {
      if (event.type === 'connected') connections++
    })
    try {
      const stream = adapter.receive({ subscriberDID: device.id })
      await adapter.subscribe({ subscriberDID: device.id, topicID: TOPIC_ID })
      await first.dispose()
      await db.close()
      const { server: second } = await composeHubServer({
        authorize: () => true,
        db: open(),
        identity: replacement,
        port: Number(new URL(url).port),
        hostname: '127.0.0.1',
        purge: false,
      })
      running.push({ server: second })
      await second.listen()
      await vi.waitFor(
        () => {
          expect(repaired).toBe(1)
          expect(connections).toBeGreaterThanOrEqual(2)
        },
        { timeout: 5000 },
      )
      const sender = connect({ url, serverID: replacement.id })
      const next = stream[Symbol.asyncIterator]().next()
      const { sequenceID } = await sender.request('hub/v1/publish', {
        param: { topicID: TOPIC_ID, payload: PAYLOAD },
      })
      await expect(next).resolves.toMatchObject({ done: false, value: { sequenceID } })
    } finally {
      await adapter.dispose()
    }
  })

  const restarts = [
    { name: 'a hub restart keeps subscriptions', documents: true, changed: false, recover: false },
    ...[false, true].flatMap((documents) =>
      [false, true].map((recover) => ({
        name: `authenticated adapter handles a signed restart (recover: ${recover})${documents ? ' with documents' : ''}`,
        documents,
        changed: true,
        recover,
      })),
    ),
  ]
  for (const { name, documents, changed, recover } of restarts) {
    test(name, async () => {
      const makeIdentity = documents ? deviceIdentity : randomIdentity
      const identity = await makeIdentity()
      const replacement = changed ? await makeIdentity() : identity
      const device = await makeIdentity()
      const topics = changed ? [TOPIC_ID] : [TOPIC_ID, 'B'.repeat(43)]
      const db = open()
      const { server: first } = await composeHubServer({
        authorize: () => true,
        db,
        identity,
        signReply: documents ? isVerifiableHubProcedure : true,
        port: 0,
        hostname: '127.0.0.1',
        purge: false,
      })
      running.push({ server: first })
      await first.listen()
      const url = first.url
      let pin = identity.id
      let repairs = 0
      let connections = 0
      let terminal: unknown
      const adapter = createHubLike({
        runtime: createRuntime(),
        localDID: device.id,
        authenticatedHub: {
          identity: device,
          getHubDID: () => pin,
          createTransport: () => new ClientTransport<HubProtocol>({ url: `${url}/hub` }),
        },
        onAccessDenied: async () => {
          repairs++
          pin = replacement.id
          return recover
        },
        backoffBaseMs: 10,
        backoffMaxMs: 100,
        backoffJitter: 0,
      })
      adapter.events?.on('status', (event) => {
        if (event.type === 'connected') connections++
        if (event.type === 'disconnected' && event.error != null) terminal = event.error
      })
      try {
        const stream = adapter.receive({ subscriberDID: device.id })
        for (const topicID of topics) {
          await adapter.subscribe({ subscriberDID: device.id, topicID })
        }
        await first.dispose()
        await db.close()
        const { server: second } = await composeHubServer({
          authorize: () => true,
          db: open(),
          identity: replacement,
          signReply: documents ? isVerifiableHubProcedure : true,
          port: Number(new URL(url).port),
          hostname: '127.0.0.1',
          purge: false,
        })
        running.push({ server: second })
        await second.listen()
        if (changed) await vi.waitFor(() => expect(repairs).toBe(1), { timeout: 5000 })
        if (!changed || recover) {
          await vi.waitFor(() => expect(connections).toBeGreaterThanOrEqual(2), { timeout: 5000 })
          expect(adapter.chain?.audience).toBe(replacement.id)
          const sender = connect({ url, serverID: replacement.id })
          const iterator = stream[Symbol.asyncIterator]()
          for (const topicID of topics) {
            const next = iterator.next()
            const { sequenceID } = await sender.request('hub/v1/publish', {
              param: { topicID, payload: PAYLOAD },
            })
            await expect(next).resolves.toMatchObject({
              done: false,
              value: { sequenceID, topicID },
            })
          }
        } else {
          await vi.waitFor(() => {
            expect(terminal).toMatchObject({
              code: 'EK04',
              data: { reason: 'ACCESS_DENIED' },
              message: 'Invalid audience',
            })
          })
          await expect(adapter.retryNow()).rejects.toBe(terminal)
          await expect(stream[Symbol.asyncIterator]().next()).resolves.toMatchObject({ done: true })
        }
        expect(repairs).toBe(changed ? 1 : 0)
      } finally {
        await adapter.dispose()
      }
    })
  }

  test('reconnects fail fast during shutdown', async () => {
    const db = open()
    const { server, identity } = await start({ db, authorize: () => true })
    const client = connect({ url: server.url, serverID: identity.id })
    const disposal = server.dispose()
    const request = client.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    let timer: ReturnType<typeof setTimeout> | undefined
    const outcome = await Promise.race([
      request.then(
        () => ({ status: 'resolved' as const }),
        (error: unknown) => ({ status: 'rejected' as const, error }),
      ),
      new Promise<{ status: 'timeout' }>((resolve) => {
        timer = setTimeout(() => resolve({ status: 'timeout' as const }), 1000)
      }),
    ])
    clearTimeout(timer)
    expect(outcome.status).toBe('rejected')
    if (outcome.status === 'rejected') {
      expect(causeCodes(outcome.error)).toContain('ECONNREFUSED')
    }
    await disposal
  })
})

describe.skipIf(postgresBackend == null)('hub HTTP deployment (postgres)', () => {
  const running: Array<HubServerComposition['server']> = []
  const clients: Array<ConnectedClient> = []

  afterEach(async () => {
    for (const server of running.splice(0).reverse()) await server.dispose()
    for (const { client, transport } of clients.splice(0).reverse()) {
      await client.dispose()
      await transport.dispose()
    }
    await postgresBackend?.cleanup()
  })

  test('two servers share one Postgres database', async () => {
    const backend = postgresBackend
    if (backend == null) throw new Error('Postgres backend unavailable')
    const open = await backend.createReopenable()
    const dbA = open()
    const identity = randomIdentity()
    const { server: serverA } = await composeHubServer({
      authorize: () => true,
      db: dbA,
      identity,
      port: 0,
      hostname: '127.0.0.1',
      purge: false,
    })
    running.push(serverA)
    await serverA.listen()
    const dbB = open()
    const { server: serverB } = await composeHubServer({
      authorize: () => true,
      db: dbB,
      identity,
      port: 0,
      hostname: '127.0.0.1',
      purge: false,
    })
    running.push(serverB)
    await serverB.listen()
    const transportA = new ClientTransport<HubProtocol>({ url: `${serverA.url}/hub` })
    const clientA = new Client<HubProtocol>({
      transport: transportA,
      identity: randomIdentity(),
      serverID: identity.id,
    })
    clients.push({ client: clientA, transport: transportA })
    const transportB = new ClientTransport<HubProtocol>({ url: `${serverB.url}/hub` })
    const clientB = new Client<HubProtocol>({
      transport: transportB,
      identity: randomIdentity(),
      serverID: identity.id,
    })
    clients.push({ client: clientB, transport: transportB })
    await clientB.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    await clientA.request('hub/v1/subscribe', { param: { topicID: TOPIC_ID } })
    await clientA.request('hub/v1/publish', {
      param: { topicID: TOPIC_ID, payload: PAYLOAD, retain: 'log' },
    })
    const fetched = await clientB.request('hub/v1/topic/fetch', { param: { topicID: TOPIC_ID } })
    expect(fetched.messages).toMatchObject([{ payload: PAYLOAD }])
  })
})
