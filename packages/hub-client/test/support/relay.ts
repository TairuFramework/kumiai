import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import type { OwnIdentity } from '@kokuin/token'
import { randomIdentity } from '@kokuin/token'
import { createHubServer } from '@kumiai/hub-http'
import type { HubStore } from '@kumiai/hub-protocol'
import { getHubStore } from '@kumiai/hub-store'

export type TestRelay = {
  url: string
  identity: OwnIdentity
  store: HubStore
  db: HozonDB
  fetch: (request: Request) => Promise<Response>
  close: () => Promise<void>
}

export type StartTestRelayParams = {
  identity?: OwnIdentity
  allowedDIDs?: Array<string>
  path?: string
  /** Without a socket the URL uses a `.invalid` origin; reach the relay through `fetch`. */
  listen?: boolean
}

export async function startTestRelay(params: StartTestRelayParams = {}): Promise<TestRelay> {
  const identity = params.identity ?? randomIdentity()
  const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
  const server = await createHubServer({
    db,
    identity,
    path: params.path ?? '/relay',
    port: 0,
    health: { livePath: '/health' },
    rateLimit: false,
    accessRules: {
      'hub/*': params.allowedDIDs == null ? { allow: true } : { allow: params.allowedDIDs },
    },
    transport: { maxRequestBodySize: 8 * 1024 * 1024, maxSessionBufferBytes: 8 * 1024 * 1024 },
    purge: { olderThan: 2592000 },
  })
  if (params.listen !== false) await server.listen()
  return {
    url: `${params.listen === false ? 'http://relay.invalid' : server.url}${params.path ?? '/relay'}`,
    identity,
    db,
    store: await getHubStore(db),
    fetch: async (request) => server.app.fetch(request),
    close: async () => {
      await server.close()
    },
  }
}
