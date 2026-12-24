import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { createHub } from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'

test('createHub signs request results and refusals', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const identity = randomIdentity()
  const hub = createHub({
    identity,
    transport: transports.server,
    store: createMemoryStore(),
    signReply: true,
    purge: false,
  })
  const client = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: identity.id,
    verifyReply: true,
    transport: transports.client,
  })
  try {
    await expect(client.request('hub/v1/keypackage/status', { param: {} })).resolves.toEqual({
      count: 0,
      lastResort: null,
    })
    await expect(
      client.request('hub/v1/chain/info', { param: { chainID: 'A'.repeat(43) } }),
    ).rejects.toMatchObject({ code: 'KM05', data: { reason: 'NODE_UNKNOWN' } })
    expect(client.verifiedServerID).toBe(identity.id)
  } finally {
    await client.dispose()
    await hub.dispose()
    await transports.dispose()
  }
})
