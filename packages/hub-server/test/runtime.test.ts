import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { toB64 } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { expect, test } from 'vitest'

import { createHandlers } from '../src/handlers.js'
import { createHub } from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { HubClientRegistry } from '../src/registry.js'
import { chainID, DID, genesis, genesisKey, NOW, proof, SERVER } from './fixtures/chain.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

const registration = { genesisKey: toB64(genesisKey.publicKey), genesis: toB64(genesis()) }

test('the memory store takes its identity and its clock from the runtime', async () => {
  let time = 1_000_000
  const runtime = createRuntime({ getRandomID: () => 'store-from-runtime', now: () => time })
  const store = createMemoryStore({ runtime })
  expect(await store.storeID()).toBe('store-from-runtime')

  await store.storeKeyPackage({ ownerDID: DID, keyPackage: 'expires', notAfter: 1_060 })
  time += 59_000
  expect(await store.countKeyPackages({ ownerDID: DID })).toBe(1)
  time += 1_000
  expect(await store.countKeyPackages({ ownerDID: DID })).toBe(0)
})

test('handlers check proofs against the runtime clock in seconds', async () => {
  const handlers = createHandlers({
    store: createMemoryStore(),
    registry: new HubClientRegistry(),
    serverDID: SERVER,
    runtime: createRuntime({ now: () => NOW * 1000 }),
  })
  const context = (param: Record<string, unknown>) =>
    ({ param, message: { payload: { iss: DID } } }) as never
  await handlers['hub/v1/chain/register'](context(registration))
  await expect(
    handlers['hub/v1/chain/prove'](context({ proof: toB64(proof()) })),
  ).resolves.toMatchObject({ live: true })
  await expect(
    handlers['hub/v1/chain/prove'](context({ proof: toB64(proof({ issuedAt: NOW - 301 })) })),
  ).rejects.toMatchObject({ reason: 'INVALID_STATEMENT' })
})

test('createHub gives its runtime clocks to the proof checks and the rate limits', async () => {
  const transports: HubTransports = new DirectTransports()
  const hubIdentity = randomIdentity()
  const identity = randomIdentity()
  const hub = createHub({
    runtime: createRuntime({ now: () => NOW * 1000, monotonicNow: () => 0 }),
    identity: hubIdentity,
    store: createMemoryStore(),
    transport: transports.server,
    rateLimits: { perDID: { rate: 1_000_000, burst: 2 } },
    purge: false,
  })
  const client = new Client<HubProtocol>({
    transport: transports.client,
    identity,
    serverID: hubIdentity.id,
  })
  try {
    await client.request('hub/v1/chain/register', { param: registration })
    const accepted = proof({ audience: hubIdentity.id, requesterDID: identity.id })
    await expect(
      client.request('hub/v1/chain/prove', { param: { proof: toB64(accepted) } }),
    ).resolves.toMatchObject({ live: true })
    await expect(client.request('hub/v1/chain/info', { param: { chainID } })).rejects.toMatchObject(
      { reason: 'RATE_LIMITED' },
    )
  } finally {
    await hub.dispose()
    await transports.dispose()
  }
})
