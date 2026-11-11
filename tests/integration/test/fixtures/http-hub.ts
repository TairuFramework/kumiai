import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import { HubClient } from '@kumiai/hub-client'
import { createHubServer, type HubPluginParams } from '@kumiai/hub-http'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'

import { hubOverClient, type WireConnection } from '../log-hub-over-wire.js'

type HubStoreOptions = NonNullable<HubPluginParams['store']>

export type HttpHub = {
  url: string
  serverDID: string
  connect(
    identity: OwnIdentity,
    options?: { serverID?: string },
  ): WireConnection & { client: HubClient }
  stop(): Promise<void>
  restart(): Promise<void>
  dispose(): Promise<void>
}

export async function startHttpHub(
  params: {
    rateLimit?: { windowMs: number; limit: number } | false
    store?: HubStoreOptions
    authorize?: AuthorizeHook
  } = {},
): Promise<HttpHub> {
  const directory = await mkdtemp(join(tmpdir(), 'kumiai-http-hub-'))
  const database = join(directory, 'hub.db')
  const identity = randomIdentity()
  const connections = new Set<WireConnection>()
  let server: Awaited<ReturnType<typeof createHubServer>> | undefined
  let port = 0
  let disposed = false

  async function listen(): Promise<void> {
    const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database }) })
    try {
      server = await createHubServer({
        db,
        identity,
        port,
        hostname: '127.0.0.1',
        purge: false,
        receiveAuthCacheTTL: 0,
        rateLimit: params.rateLimit ?? false,
        store: params.store,
        authorize: params.authorize,
        plugins: [
          {
            name: 'test:http-hub-connections',
            dependsOn: [],
            setup(ctx) {
              ctx.middleware(async (context, next) => {
                await next()
                // Contains an upstream defect: @enkaku/http-fetch 0.23 errors its session on a
                // stale pooled socket after a same-port restart (ECONNRESET, no recovery). Remove
                // once http-fetch recovers; tracked in the 2.4 carry-forward.
                context.header('Connection', 'close')
              })
            },
          },
        ],
      })
      await server.listen()
      port = Number(new URL(server.url).port)
    } catch (error) {
      await server?.dispose()
      server = undefined
      await db.close()
      throw error
    }
  }

  async function stop(): Promise<void> {
    await server?.dispose()
    server = undefined
  }

  try {
    await listen()
  } catch (error) {
    await rm(directory, { recursive: true, force: true })
    throw error
  }
  const url = `http://127.0.0.1:${port}`

  return {
    url,
    serverDID: identity.id,
    connect(member, options) {
      if (disposed || server == null) throw new Error('HTTP hub is not running')
      const transport = new ClientTransport<HubProtocol>({ url: `${url}/hub` })
      const rpc = new Client<HubProtocol>({
        transport,
        identity: member,
        serverID: options?.serverID ?? identity.id,
      })
      const client = new HubClient({ client: rpc })
      const connection = hubOverClient({
        client,
        disconnect: async () => {
          connections.delete(connection)
          try {
            await rpc.dispose()
          } finally {
            await transport.dispose()
          }
        },
      })
      connections.add(connection)
      return { ...connection, client }
    },
    stop,
    async restart() {
      if (disposed) throw new Error('HTTP hub is disposed')
      await stop()
      await listen()
    },
    async dispose() {
      if (disposed) return
      disposed = true
      try {
        await Promise.all([...connections].map((connection) => connection.disconnect()))
      } finally {
        try {
          await stop()
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
    },
  }
}
