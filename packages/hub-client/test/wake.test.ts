import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import type { HubProtocol, WakeRegistry, WakeSender } from '@kumiai/hub-protocol'
import { openWakeHint, sealWakeHint } from '@kumiai/hub-protocol'
import { createHub, createMemoryStore, type HubInstance } from '@kumiai/hub-server'
import { createMemoryWakeRegistry } from '@kumiai/hub-wake'
import { fromB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { describe, expect, test } from 'vitest'

import { HubClient } from '../src/client.js'
import { openWakeHint as openWakeHintViaIndex } from '../src/index.js'
import { createWakeKeys } from '../src/wake-keys.js'

type HubTransports = DirectTransports<
  AnyServerMessageOf<HubProtocol>,
  AnyClientMessageOf<HubProtocol>
>

const NOOP_WAKE_SENDER: WakeSender = { send: async () => 'delivered' }

const deviceKeys = createWakeKeys()

type TestHub = { hub: HubInstance; hubID: string; transports: HubTransports }

function createTestHub(options: { wake?: { registry: WakeRegistry } } = {}): TestHub {
  const store = createMemoryStore()
  const hubIdentity = randomIdentity()
  const transports: HubTransports = new DirectTransports()
  const hub = createHub({
    transport: transports.server,
    store,
    identity: hubIdentity,
    wake:
      options.wake == null
        ? undefined
        : { registry: options.wake.registry, sender: NOOP_WAKE_SENDER },
  })
  return { hub, hubID: hubIdentity.id, transports }
}

function createTestClient(testHub: TestHub, identity = randomIdentity()) {
  const transports: HubTransports = new DirectTransports()
  testHub.hub.server.handle(transports.server)
  const rawClient = new Client<HubProtocol>({
    transport: transports.client,
    identity,
    serverID: testHub.hubID,
  })
  const client = new HubClient({ client: rawClient })
  return { client, identity, transports }
}

describe('createWakeKeys', () => {
  test('produces RFC 8291 sized material', () => {
    const keys = createWakeKeys()
    expect(Buffer.from(keys.publicKey, 'base64url')).toHaveLength(65)
    expect(Buffer.from(keys.authSecret, 'base64url')).toHaveLength(16)
    expect(keys.privateKey).toHaveLength(32)
  })

  test('opens what the hub would seal for it', () => {
    const keys = createWakeKeys()
    const body = sealWakeHint({
      hint: { topicID: 'topic-a', sequenceID: '007', count: 2 },
      recipient: {
        publicKey: new Uint8Array(Buffer.from(keys.publicKey, 'base64url')),
        authSecret: new Uint8Array(Buffer.from(keys.authSecret, 'base64url')),
      },
    })
    expect(
      openWakeHint({
        body,
        opener: {
          privateKey: keys.privateKey,
          authSecret: new Uint8Array(Buffer.from(keys.authSecret, 'base64url')),
        },
      }),
    ).toEqual({ topicID: 'topic-a', sequenceID: '007', count: 2 })
  })

  test('each call is a fresh keypair', () => {
    const a = createWakeKeys()
    const b = createWakeKeys()
    expect(a.publicKey).not.toBe(b.publicKey)
    expect(a.authSecret).not.toBe(b.authSecret)
  })

  test('takes ALL its randomness from the injected runtime', () => {
    const draws: Array<number> = []
    const fill7 = <T extends ArrayBufferView>(array: T): T => {
      new Uint8Array(array.buffer, array.byteOffset, array.byteLength).fill(7)
      return array
    }
    const keys = createWakeKeys({
      runtime: createRuntime({
        getRandomValues: <T extends ArrayBufferView>(array: T): T => {
          draws.push(array.byteLength)
          return fill7(array)
        },
      }),
    })

    expect(draws).toEqual([48, 16])
    expect(fromB64U(keys.authSecret)).toEqual(new Uint8Array(16).fill(7))
    expect(createWakeKeys({ runtime: createRuntime({ getRandomValues: fill7 }) })).toEqual(keys)
  })
})

describe('HubClient.registerWake', () => {
  test('stores the exact kind, endpoint, publicKey and authSecret for the caller', async () => {
    const registry = createMemoryWakeRegistry()
    const testHub = createTestHub({ wake: { registry } })
    const { client, identity, transports } = createTestClient(testHub)

    await client.registerWake({
      kind: 'webpush',
      endpoint: 'https://push.example/a',
      publicKey: deviceKeys.publicKey,
      authSecret: deviceKeys.authSecret,
    })

    const stored = await registry.get(identity.id)
    expect(stored?.kind).toBe('webpush')
    expect(stored?.endpoint).toBe('https://push.example/a')
    expect(stored?.publicKey).toBe(deviceKeys.publicKey)
    expect(stored?.authSecret).toBe(deviceKeys.authSecret)

    await transports.dispose()
  })

  test('passing expiresAt stores it', async () => {
    const registry = createMemoryWakeRegistry()
    const testHub = createTestHub({ wake: { registry } })
    const { client, identity, transports } = createTestClient(testHub)
    const expiresAt = Math.floor(Date.now() / 1000) + 3600

    await client.registerWake({
      kind: 'webpush',
      endpoint: 'https://push.example/a',
      publicKey: deviceKeys.publicKey,
      authSecret: deviceKeys.authSecret,
      expiresAt,
    })

    expect((await registry.get(identity.id))?.expiresAt).toBe(expiresAt)

    await transports.dispose()
  })

  test('omitting expiresAt sends a request param with no expiresAt key at all', async () => {
    const calls: Array<{ procedure: string; param: unknown }> = []
    const stubClient = {
      request: (procedure: string, options: { param: unknown }) => {
        calls.push({ procedure, param: options.param })
        return Object.assign(Promise.resolve({ registered: true }), {
          procedure,
          type: 'request',
          id: crypto.randomUUID(),
          abort: () => {},
          signal: new AbortController().signal,
        })
      },
    } as unknown as Client<HubProtocol>
    const client = new HubClient({ client: stubClient })

    await client.registerWake({
      kind: 'webpush',
      endpoint: 'https://push.example/a',
      publicKey: deviceKeys.publicKey,
      authSecret: deviceKeys.authSecret,
    })

    expect(calls).toHaveLength(1)
    expect(calls[0]?.procedure).toBe('hub/v1/wake/register')
    const param = calls[0]?.param as Record<string, unknown>
    expect('expiresAt' in param).toBe(false)
  })

  test('rejects with WAKE_NOT_SUPPORTED against a hub built without wake', async () => {
    const testHub = createTestHub()
    const { client, transports } = createTestClient(testHub)

    await expect(
      client.registerWake({
        kind: 'webpush',
        endpoint: 'https://push.example/a',
        publicKey: deviceKeys.publicKey,
        authSecret: deviceKeys.authSecret,
      }),
    ).rejects.toMatchObject({
      code: 'KM11',
      data: { reason: 'WAKE_NOT_SUPPORTED' },
    })

    await transports.dispose()
  })
})

describe('HubClient.unregisterWake', () => {
  test('reports true when a registration existed, false when there was none', async () => {
    const registry = createMemoryWakeRegistry()
    const testHub = createTestHub({ wake: { registry } })
    const { client, transports } = createTestClient(testHub)

    const before = await client.unregisterWake()
    expect(before.unregistered).toBe(false)

    await client.registerWake({
      kind: 'webpush',
      endpoint: 'https://push.example/a',
      publicKey: deviceKeys.publicKey,
      authSecret: deviceKeys.authSecret,
    })
    const after = await client.unregisterWake()
    expect(after.unregistered).toBe(true)

    await transports.dispose()
  })
})

describe('wake registration round trip', () => {
  test('a hint sealed to a just-registered device opens with the device private key', async () => {
    const registry = createMemoryWakeRegistry()
    const testHub = createTestHub({ wake: { registry } })
    const { client, identity, transports } = createTestClient(testHub)
    const keys = createWakeKeys()

    await client.registerWake({
      kind: 'webpush',
      endpoint: 'https://push.example/x',
      publicKey: keys.publicKey,
      authSecret: keys.authSecret,
    })

    const stored = await registry.get(identity.id)
    expect(stored).not.toBeNull()
    if (stored == null) {
      throw new Error('unreachable')
    }

    const body = sealWakeHint({
      hint: { topicID: 'topic-a', sequenceID: '007', count: 2 },
      recipient: {
        publicKey: fromB64U(stored.publicKey),
        authSecret: fromB64U(stored.authSecret),
      },
    })

    expect(
      openWakeHintViaIndex({
        body,
        opener: {
          privateKey: keys.privateKey,
          authSecret: fromB64U(keys.authSecret),
        },
      }),
    ).toEqual({ topicID: 'topic-a', sequenceID: '007', count: 2 })

    await transports.dispose()
  })
})
