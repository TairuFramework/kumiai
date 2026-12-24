import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { expect, test } from 'vitest'

import { HubClient } from '../src/client.js'

test('authenticated info reads store identity once per server start', async () => {
  const store = createMemoryStore()
  const storeID = crypto.randomUUID()
  let storeIDCalls = 0
  store.storeID = async () => {
    storeIDCalls++
    return storeID
  }
  const identity = randomIdentity()
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const hub = createHub({
    store,
    identity,
    transport: transports.server,
    purge: false,
    rateLimits: { perDID: { rate: 0, burst: 2 } },
  })
  const connections: Array<typeof transports> = []
  try {
    expect(storeIDCalls).toBe(1)
    const caller = randomIdentity()
    for (let index = 0; index < 2; index++) {
      const connection = new DirectTransports<
        AnyServerMessageOf<HubProtocol>,
        AnyClientMessageOf<HubProtocol>
      >()
      connections.push(connection)
      hub.server.handle(connection.server)
      const raw = new Client<HubProtocol>({
        identity: caller,
        serverID: identity.id,
        transport: connection.client,
      })
      const client = new HubClient({ client: raw })
      expect(await client.info()).toEqual({ storeID })
      if (index === 1)
        await expect(client.info()).rejects.toMatchObject({
          code: 'KM07',
          data: { reason: 'RATE_LIMITED' },
        })
    }
    const unsigned = new Client<HubProtocol>({
      transport: transports.client,
      serverID: identity.id,
    })
    await expect(unsigned.request('hub/v1/info', { param: {} })).rejects.toThrow()
    expect(storeIDCalls).toBe(1)
  } finally {
    await hub.dispose()
    await Promise.all(connections.map((connection) => connection.dispose()))
    await transports.dispose()
  }
})

test.each(['', null])(
  'invalid store identity %s is refused without a fallback',
  async (storeID) => {
    const store = createMemoryStore()
    store.storeID = async () => {
      if (storeID === null) throw new Error('Store identity is unsupported')
      return storeID
    }
    const identity = randomIdentity()
    const transports = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const hub = createHub({ store, identity, transport: transports.server, purge: false })
    const client = new HubClient({
      client: new Client<HubProtocol>({
        identity: randomIdentity(),
        serverID: identity.id,
        transport: transports.client,
      }),
    })
    try {
      await expect(client.info()).rejects.toThrow()
      await expect(client.info()).rejects.toThrow()
    } finally {
      await hub.dispose()
      await transports.dispose()
    }
  },
)
