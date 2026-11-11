import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { createHubServer } from '../src/server.js'

const TOPIC = 'AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE'

test.each(['idle', 'fresh'] as const)(
  'same-port restart preserves log fetch through a %s HTTP client',
  async (connection) => {
    const directory = await mkdtemp(join(tmpdir(), 'kumiai-http-restart-'))
    const database = join(directory, 'hub.db')
    const identity = randomIdentity()
    const caller = randomIdentity()
    const servers: Array<Awaited<ReturnType<typeof createHubServer>>> = []
    const clients: Array<{ client: Client<HubProtocol>; transport: ClientTransport<HubProtocol> }> =
      []
    async function start(port = 0) {
      const server = await createHubServer({
        db: database,
        identity,
        hostname: '127.0.0.1',
        port,
        purge: false,
        rateLimit: false,
      })
      servers.push(server)
      await server.listen()
      return server
    }
    function connect(url: string, member: OwnIdentity) {
      const transport = new ClientTransport<HubProtocol>({ url: `${url}/hub` })
      const client = new Client<HubProtocol>({ transport, identity: member, serverID: identity.id })
      clients.push({ client, transport })
      return client
    }
    try {
      const first = await start()
      const client = connect(first.url, caller)
      await client.request('hub/v1/subscribe', { param: { topicID: TOPIC } })
      const published = await client.request('hub/v1/publish', {
        param: { topicID: TOPIC, payload: 'aGVsbG8=', retain: 'log' },
      })
      await first.dispose()
      const second = await start(Number(new URL(first.url).port))
      expect(second.url).toBe(first.url)
      const reconnected = connection === 'fresh' ? connect(second.url, caller) : client
      await expect(
        reconnected.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } }),
        'the first fetch after same-port restart must retain the original log entry',
      ).resolves.toMatchObject({
        messages: [{ sequenceID: published.sequenceID, payload: 'aGVsbG8=' }],
        head: published.sequenceID,
      })
    } finally {
      try {
        for (const { client, transport } of clients) {
          try {
            await client.dispose()
          } finally {
            await transport.dispose()
          }
        }
      } finally {
        try {
          await Promise.all(servers.map((server) => server.dispose()))
        } finally {
          await rm(directory, { recursive: true, force: true })
        }
      }
    }
  },
)
