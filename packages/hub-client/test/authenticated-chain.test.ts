import { Client, ServerAuthenticationError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { nobleCrypto } from '@kokuin/crypto'
import { normalizeDID, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import type { AuthorizeHook } from '@kumiai/hub-server'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import type { HubAccessDenial } from '../src/hub-like.js'
import { createHubLike } from '../src/hub-like.js'
import type { AuthenticatedHubParams } from '../src/hub-like-types.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function fixture(
  signReply = true,
  options: Partial<AuthenticatedHubParams> = {},
  authorize?: AuthorizeHook,
) {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const identity = randomIdentity()
  const device = randomIdentity()
  const hub = createHub({
    identity,
    signReply,
    authorize,
    transport: transports.server,
    store: createMemoryStore(),
    purge: false,
  })
  cleanup.push(
    () => transports.dispose(),
    () => hub.dispose(),
  )
  let reads = 0
  let pin: string = identity.id
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: device.id,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
    authenticatedHub: {
      identity: device,
      getHubDID: () => {
        reads++
        return pin
      },
      createTransport: () => transports.client,
      ...options,
    },
  })
  cleanup.push(() => adapter.dispose())
  return {
    adapter,
    identity,
    reads: () => reads,
    setPin: (value: string) => {
      pin = value
    },
  }
}

function chainOf(adapter: { chain?: HubChainCapability }): HubChainCapability {
  expect(adapter.chain).toBeDefined()
  if (adapter.chain == null) throw new Error('Missing chain capability')
  return adapter.chain
}

test('the authenticated capability exists before opening and pins each connection once', async () => {
  const f = fixture()
  const chain = chainOf(f.adapter)
  expect(chain.audience).toBe(normalizeDID(f.identity.id))
  const reads = f.reads()
  await expect(chain.info({ chainID: 'A'.repeat(43) })).rejects.toMatchObject({
    code: 'KM05',
    data: { reason: 'NODE_UNKNOWN' },
  })
  await expect(chain.info({ chainID: 'A'.repeat(43) })).rejects.toMatchObject({
    name: 'RequestError',
    code: 'KM05',
    data: { reason: 'NODE_UNKNOWN' },
  })
  expect(f.reads()).toBe(reads + 1)
  expect(chain.audience).toBe(normalizeDID(f.identity.id))
  expect(f.reads()).toBe(reads + 1)
})

test('an unsigned chain refusal is never interpreted as a hub error', async () => {
  const f = fixture(false)
  await expect(chainOf(f.adapter).info({ chainID: 'A'.repeat(43) })).rejects.toBeInstanceOf(
    ServerAuthenticationError,
  )
})

test('the legacy factory has no chain capability', async () => {
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    createClient: () =>
      new Client<HubProtocol>({
        transport: new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >().client,
      }),
  })
  expect(adapter.chain).toBeUndefined()
  await adapter.dispose()
})

function reconnectingFixture(
  onAccessDenied?: (denial: HubAccessDenial) => Promise<boolean>,
  authorize?: AuthorizeHook,
) {
  const initial = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const firstIdentity = randomIdentity()
  let identity = firstIdentity
  let pin = firstIdentity.id
  let connections = 0
  let failures = 0
  let last = initial
  const hub = createHub({
    identity,
    signReply: true,
    authorize,
    transport: initial.server,
    store: createMemoryStore(),
    purge: false,
  })
  cleanup.push(
    () => initial.dispose(),
    () => hub.dispose(),
  )
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    authenticatedHub: {
      identity: randomIdentity(),
      getHubDID: () => pin,
      createTransport: () => {
        connections++
        if (failures > 0) {
          failures--
          throw new Error('Candidate failed')
        }
        const next = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        last = next
        cleanup.unshift(() => next.dispose())
        if (identity === firstIdentity) hub.server.handle(next.server)
        else {
          const replacement = createHub({
            identity,
            signReply: true,
            authorize,
            transport: next.server,
            store: createMemoryStore(),
            purge: false,
          })
          cleanup.unshift(() => replacement.dispose())
        }
        return next.client
      },
    },
    onAccessDenied,
    backoffBaseMs: 5,
    backoffMaxMs: 20,
    backoffJitter: 0,
  })
  cleanup.push(() => adapter.dispose())
  return {
    adapter,
    connections: () => connections,
    failNext: () => {
      failures++
    },
    change: () => {
      identity = randomIdentity()
      pin = identity.id
      return pin
    },
    restart: () => {
      identity = randomIdentity()
      return identity.id
    },
    approvePin: () => {
      pin = identity.id
    },
    disconnect: () => last.dispose(),
  }
}

test('an unapproved identity change closes before creating a transport', async () => {
  const f = reconnectingFixture()
  await expect(chainOf(f.adapter).info({ chainID: 'A'.repeat(43) })).rejects.toMatchObject({
    code: 'KM05',
    data: { reason: 'NODE_UNKNOWN' },
  })
  f.change()
  await f.disconnect()
  await expect
    .poll(async () => {
      try {
        await f.adapter.retryNow()
        return 'open'
      } catch (error) {
        return error instanceof Error ? error.name : 'unknown'
      }
    })
    .toBe('HubIdentityChangedError')
  expect(f.connections()).toBe(1)
})

for (const recover of [false, true]) {
  test(`a signed refusal by a restarted hub runs the repair handler (recover: ${recover})`, async () => {
    let repairs = 0
    const refused: Array<string | undefined> = []
    const f = reconnectingFixture(
      async ({ refusedDID }) => {
        repairs++
        refused.push(refusedDID)
        f.approvePin()
        return recover
      },
      () => true,
    )
    const audience = chainOf(f.adapter).audience
    const audiences: Array<string> = []
    await f.adapter.subscribe({
      subscriberDID: 'ignored',
      topicID: 'A'.repeat(43),
      proof: async () => {
        audiences.push(chainOf(f.adapter).audience)
        return 'AA=='
      },
    })
    const replacement = f.restart()
    await f.disconnect()
    await expect.poll(() => repairs).toBe(1)
    expect(refused).toEqual([audience])
    if (recover) {
      await expect.poll(() => chainOf(f.adapter).audience).toBe(replacement)
      await expect.poll(() => f.adapter.retryNow()).toBe(true)
      expect(audience).not.toBe(replacement)
      expect(audiences[0]).toBe(audience)
      expect(audiences.at(-1)).toBe(replacement)
      f.change()
      await f.disconnect()
      await expect
        .poll(async () => {
          try {
            await f.adapter.retryNow()
            return 'open'
          } catch (error) {
            return error instanceof Error ? error.name : 'unknown'
          }
        })
        .toBe('HubIdentityChangedError')
      expect(repairs).toBe(1)
    } else {
      await expect(f.adapter.retryNow()).rejects.toMatchObject({
        code: 'EK04',
        data: { reason: 'ACCESS_DENIED' },
        message: 'Invalid audience',
      })
    }
  })
}

test('a failed first candidate does not establish an identity baseline', async () => {
  const f = reconnectingFixture()
  f.failNext()
  await expect(chainOf(f.adapter).info({ chainID: 'A'.repeat(43) })).rejects.toThrow(
    'Candidate failed',
  )
  const replacement = f.change()
  await expect.poll(() => f.adapter.retryNow()).toBe(true)
  expect(chainOf(f.adapter).audience).toBe(replacement)
  await expect(chainOf(f.adapter).info({ chainID: 'A'.repeat(43) })).rejects.toMatchObject({
    name: 'RequestError',
    code: 'KM05',
    data: { reason: 'NODE_UNKNOWN' },
  })
  f.change()
  await f.disconnect()
  await expect
    .poll(async () => {
      try {
        await f.adapter.retryNow()
        return 'open'
      } catch (error) {
        return error instanceof Error ? error.name : 'unknown'
      }
    })
    .toBe('HubIdentityChangedError')
})

test('after disposal the audience falls back to the configured pin', async () => {
  const f = fixture()
  await expect(chainOf(f.adapter).info({ chainID: 'A'.repeat(43) })).rejects.toMatchObject({
    code: 'KM05',
    data: { reason: 'NODE_UNKNOWN' },
  })
  await f.adapter.dispose()
  const replacement = randomIdentity().id
  f.setPin(replacement)
  expect(chainOf(f.adapter).audience).toBe(replacement)
})

test('resolves an initially unknown DID before connecting', async () => {
  const resolveHubDID = vi.fn(async () => f.identity.id)
  const f = fixture(true, { getHubDID: () => undefined, resolveHubDID })
  expect(chainOf(f.adapter).audience).toBe('')
  await f.adapter.info?.()
  expect(resolveHubDID).toHaveBeenCalledTimes(1)
  expect(chainOf(f.adapter).audience).toBe(normalizeDID(f.identity.id))
})

test('retries rejected lookups with connection backoff', async () => {
  const resolveHubDID = vi.fn(async () => {
    if (resolveHubDID.mock.calls.length < 3) throw new Error('Lookup unavailable')
    return f.identity.id
  })
  const f = fixture(true, { resolveHubDID })
  await expect(f.adapter.info?.()).rejects.toThrow('Lookup unavailable')
  await expect.poll(() => f.adapter.connected).toBe(true)
  expect(resolveHubDID).toHaveBeenCalledTimes(3)
  await f.adapter.info?.()
})

test('disposal aborts a pending lookup without creating transport', async () => {
  let signal: AbortSignal | undefined
  let finish: (did: string) => void = () => {}
  const createTransport = vi.fn()
  const f = fixture(true, {
    resolveHubDID: (attemptSignal) => {
      signal = attemptSignal
      return new Promise<string>((resolve) => {
        finish = resolve
      })
    },
    createTransport,
  })
  const pending = f.adapter.info?.()
  const rejected = expect(pending).rejects.toThrow()
  await expect.poll(() => signal != null).toBe(true)
  const disposed = f.adapter.dispose()
  expect(signal?.aborted).toBe(true)
  await disposed
  await rejected
  finish(f.identity.id)
  await Promise.resolve()
  expect(createTransport).not.toHaveBeenCalled()
})

test('an unknown DID without a resolver fails before transport creation', async () => {
  const createTransport = vi.fn()
  const f = fixture(true, { getHubDID: () => undefined, createTransport })
  await expect(f.adapter.info?.()).rejects.toThrow('Hub DID is unavailable')
  expect(createTransport).not.toHaveBeenCalled()
})

test('a resolved DID differing from the server is refused', async () => {
  const f = fixture(true, { resolveHubDID: async () => randomIdentity().id })
  await expect(f.adapter.info?.()).rejects.toThrow()
  expect(f.adapter.connected).toBe(false)
})

test('the adapter uses the injected crypto provider', async () => {
  const verify = vi.fn(nobleCrypto.verify)
  const f = fixture(true, { crypto: { ...nobleCrypto, verify } })
  await f.adapter.info?.()
  expect(verify).toHaveBeenCalled()
})

test('authenticated unanchored topics work without chain support', async () => {
  const f = fixture(true, {}, () => true)
  await f.adapter.subscribe({ subscriberDID: randomIdentity().id, topicID: 'A'.repeat(43) })
  await f.adapter.publish({
    senderDID: randomIdentity().id,
    topicID: 'A'.repeat(43),
    payload: new Uint8Array([1]),
    retain: 'log',
  })
  const result = await f.adapter.fetchTopic({
    subscriberDID: randomIdentity().id,
    topicID: 'A'.repeat(43),
  })
  expect(result.messages).toHaveLength(1)
})

test('a hub that does not sign ordinary replies is refused', async () => {
  const f = fixture(false)
  await expect(f.adapter.info?.()).rejects.toBeInstanceOf(ServerAuthenticationError)
})
