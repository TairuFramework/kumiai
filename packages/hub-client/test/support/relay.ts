import { decodeMessage } from '@enkaku/transport'
import { HozonDB } from '@hozon/db'
import { NodeSQLiteAdapter } from '@hozon/node-sqlite'
import type { OwnIdentity } from '@kokuin/token'
import { randomIdentity } from '@kokuin/token'
import { createHubServer } from '@kumiai/hub-http'
import type { HubStore } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { getHubStore } from '@kumiai/hub-store'

export type TestRelay = {
  requests: Array<string>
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
  listen?: boolean
  authorize?: AuthorizeHook
  signReply?: boolean
}

export async function startTestRelay(params: StartTestRelayParams = {}): Promise<TestRelay> {
  const requests: Array<string> = []
  const identity = params.identity ?? randomIdentity()
  const db = new HozonDB({ adapter: new NodeSQLiteAdapter({ database: ':memory:' }) })
  const server = await createHubServer({
    db,
    plugins: [
      {
        name: 'test-request-record',
        dependsOn: [],
        setup(ctx) {
          ctx.middleware(async (c, next) => {
            if (c.req.method === 'POST') {
              const message = decodeMessage<{ payload?: { prc?: string } }>(
                await c.req.raw.clone().json(),
              )
              if (message.payload?.prc != null) requests.push(message.payload.prc)
            }
            await next()
          })
        },
      },
    ],
    identity,
    signReply: params.signReply,
    authorize: params.authorize,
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
    requests,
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
