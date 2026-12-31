import { setImmediate } from 'node:timers/promises'
import { ServerAuthenticationError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { createUnsignedToken, isSignedToken, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { defer } from '@sozai/async'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { HubIdentityChangedError } from '../src/errors.js'
import type { HubLikeEvent } from '../src/hub-like.js'
import { createHubLike } from '../src/hub-like.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

function fixture() {
  let identity = randomIdentity()
  let pin = identity.id
  let silent = false
  let unsigned = false
  let denySubscribe = false
  let failTransport = false
  let repairs = 0
  let requests = 0
  let latest:
    | DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
    | undefined
  let channelID: string | undefined
  let signal: AbortSignal | undefined
  const events: Array<HubLikeEvent> = []
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    authenticatedHub: {
      identity: randomIdentity(),
      getHubDID: () => pin,
      requestTimeoutMs: 300,
      createTransport: (nextSignal) => {
        signal = nextSignal
        if (failTransport) {
          failTransport = false
          throw new Error('Candidate failed')
        }
        const wire = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        latest = wire
        channelID = undefined
        const signer = identity
        cleanup.unshift(() => wire.dispose())
        void (async () => {
          for (;;) {
            const message = (await wire.server.read()).value
            if (message == null) return
            if (message.payload.typ === 'channel') channelID = message.payload.rid
            if (message.payload.typ !== 'request') continue
            requests++
            if (silent) continue
            if (!isSignedToken(message) || typeof message.payload.jti !== 'string')
              throw new Error('Expected signed request')
            const binding = { rid: message.payload.rid, req: message.payload.jti }
            const payload =
              denySubscribe && message.payload.prc === 'hub/v1/subscribe'
                ? {
                    ...binding,
                    typ: 'error' as const,
                    code: 'EK04',
                    msg: 'Denied',
                    data: { reason: 'ACCESS_DENIED' },
                  }
                : {
                    ...binding,
                    typ: 'result' as const,
                    val:
                      message.payload.prc === 'hub/v1/subscribe'
                        ? { subscribed: true, generation: String(requests) }
                        : { chainID: 'A'.repeat(43) },
                  }
            await wire.server.write(
              unsigned ? createUnsignedToken({ payload }) : await signer.signToken({ payload }),
            )
          }
        })().catch(() => {})
        return wire.client
      },
    },
    pacer: { acquire: async () => {} },
    onAccessDenied: async () => {
      repairs++
      return true
    },
    backoffBaseMs: 10_000,
    backoffMaxMs: 10_000,
    backoffJitter: 0,
  })
  adapter.events?.on('status', (event) => {
    events.push(event)
  })
  cleanup.push(() => adapter.dispose())
  const chain = adapter.chain
  if (chain == null) throw new Error('Missing chain')
  return {
    adapter,
    chain,
    events,
    repairs: () => repairs,
    requests: () => requests,
    signal: () => signal,
    verify: () => chain.register({ genesisKey: new Uint8Array(32), genesis: new Uint8Array([1]) }),
    subscribe: () => adapter.subscribe({ subscriberDID: 'ignored', topicID: 'A'.repeat(43) }),
    disconnect: async () => {
      await latest?.dispose()
      await setImmediate()
    },
    deny: async () => {
      await expect.poll(() => channelID).toBeDefined()
      if (channelID == null || latest == null) throw new Error('Missing receive channel')
      await latest.server.write(
        createUnsignedToken({
          payload: {
            typ: 'error',
            rid: channelID,
            code: 'EK04',
            msg: 'Denied',
            data: { reason: 'ACCESS_DENIED' },
          },
        }),
      )
      await expect.poll(() => repairs).toBeGreaterThan(0)
      await setImmediate()
    },
    change: () => {
      identity = randomIdentity()
      pin = identity.id
      return pin
    },
    wrongPin: () => {
      pin = randomIdentity().id
    },
    correctPin: () => {
      pin = identity.id
    },
    silence: (value: boolean) => {
      silent = value
    },
    unsigned: () => {
      unsigned = true
    },
    denySubscribe: (value: boolean) => {
      denySubscribe = value
    },
    failNext: () => {
      failTransport = true
    },
  }
}

for (const verified of [false, true]) {
  test(`a connection establishes its identity only after a verified reply (verified: ${verified})`, async () => {
    const f = fixture()
    if (verified) await f.verify()
    else {
      f.wrongPin()
      await expect(f.verify()).rejects.toBeInstanceOf(ServerAuthenticationError)
      f.correctPin()
    }
    if (verified) f.change()
    await f.disconnect()
    const attempt = f.adapter.retryNow()
    if (verified) {
      await expect(attempt).resolves.toBe(false)
      await expect(f.adapter.retryNow()).rejects.toBeInstanceOf(HubIdentityChangedError)
    } else {
      await expect(attempt).resolves.toBe(true)
      await expect(f.verify()).resolves.toEqual({ chainID: 'A'.repeat(43) })
    }
  })
}

for (const candidate of [
  'unanswered',
  'unanswered replay',
  'failed transport',
  'verified',
  'verified denial',
] as const) {
  test(`an approved ${candidate} candidate consumes only its earlier approval after verification`, async () => {
    const f = fixture()
    await f.verify()
    if (candidate === 'verified denial' || candidate === 'unanswered replay') await f.subscribe()
    await f.deny()
    f.change()
    if (candidate === 'unanswered' || candidate === 'unanswered replay') f.silence(true)
    if (candidate === 'failed transport') f.failNext()
    if (candidate === 'verified denial') {
      f.denySubscribe(true)
    }
    await expect(f.adapter.retryNow()).resolves.toBe(
      candidate === 'unanswered' || candidate === 'verified',
    )
    if (candidate === 'verified') await f.verify()
    if (candidate === 'unanswered') await expect(f.verify()).rejects.toThrow()
    if (candidate === 'verified denial') {
      await expect.poll(f.repairs).toBe(2)
      f.denySubscribe(false)
    }
    f.change()
    f.silence(false)
    await f.disconnect()
    const attempt = f.adapter.retryNow()
    if (candidate === 'verified') {
      await expect(attempt).resolves.toBe(false)
      await expect(f.adapter.retryNow()).rejects.toBeInstanceOf(HubIdentityChangedError)
    } else {
      await expect(attempt).resolves.toBe(true)
      await expect(f.verify()).resolves.toEqual({ chainID: 'A'.repeat(43) })
    }
  })
}

test('an unverified reconnect keeps the last verified identity as the baseline', async () => {
  const f = fixture()
  await f.verify()
  await f.disconnect()
  await expect(f.adapter.retryNow()).resolves.toBe(true)
  f.change()
  await f.disconnect()
  await expect(f.adapter.retryNow()).resolves.toBe(false)
  await expect(f.adapter.retryNow()).rejects.toBeInstanceOf(HubIdentityChangedError)
  expect(f.requests()).toBe(1)
})

test('an unapproved change closes iterators, aborts the transport signal and emits its typed error', async () => {
  const f = fixture()
  await f.verify()
  const receive = f.adapter.receive({ subscriberDID: 'ignored' })
  const next = receive[Symbol.asyncIterator]().next()
  f.change()
  await f.disconnect()
  await expect(f.adapter.retryNow()).resolves.toBe(false)
  await expect(next).resolves.toMatchObject({ done: true })
  expect(f.signal()?.aborted).toBe(true)
  expect(f.events).toContainEqual({
    type: 'disconnected',
    error: expect.any(HubIdentityChangedError),
  })
  expect(f.requests()).toBe(1)
})

test('a failed replay keeps the old audience while a slow proof still uses that client', async () => {
  const f = fixture()
  await f.subscribe()
  const entered = defer<void>()
  const release = defer<void>()
  const audiences: Array<string> = []
  const oldAudience = f.chain.audience
  const publish = f.adapter
    .publish({
      senderDID: 'ignored',
      topicID: 'A'.repeat(43),
      payload: new Uint8Array([1]),
      proof: async () => {
        entered.resolve()
        await release.promise
        audiences.push(f.chain.audience)
        return 'AA=='
      },
    })
    .catch(() => {})
  await entered.promise
  f.unsigned()
  await f.disconnect()
  await expect(f.adapter.retryNow()).resolves.toBe(false)
  f.wrongPin()
  const audience = f.chain.audience
  release.resolve()
  await publish
  expect(audience).toBe(oldAudience)
  expect(audiences).toEqual([oldAudience])
})

test('authenticated requests honour requestTimeoutMs when the hub never replies', async () => {
  const f = fixture()
  f.silence(true)
  await expect(f.verify()).rejects.toMatchObject({
    name: 'RequestTimeoutError',
    data: { timeoutMs: 300 },
  })
})

test('a hub ID that is not valid fails the connection and closes its transport', async () => {
  const { longForm } = await deviceIdentity()
  const wires: Array<
    DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
  > = []
  const closed = vi.fn()
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    authenticatedHub: {
      identity: randomIdentity(),
      getHubDID: () => longForm.slice(0, -1),
      createTransport: () => {
        const wire = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        void wire.client.disposed.then(closed)
        wires.push(wire)
        return wire.client
      },
    },
    backoffBaseMs: 10_000,
    backoffMaxMs: 10_000,
    backoffJitter: 0,
  })
  cleanup.push(() => adapter.dispose())
  await expect(
    adapter.subscribe({ subscriberDID: 'local', topicID: 'topic' }),
  ).rejects.toMatchObject({ reason: 'INVALID_SERVER_ID' })
  expect(wires).toHaveLength(1)
  await expect.poll(() => closed.mock.calls.length).toBe(1)
})
