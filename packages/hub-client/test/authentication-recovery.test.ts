import { setImmediate } from 'node:timers/promises'
import { RequestError, ServerAuthenticationError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { EnkakuErrors } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import {
  createUnsignedToken,
  isShortPeer4DID,
  isSignedToken,
  randomIdentity,
  type SigningIdentity,
} from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test } from 'vitest'

import { isAccessDenied } from '../src/hub-errors.js'
import { createHubLike } from '../src/hub-like.js'
import { deviceIdentity } from './fixtures/device.js'

const cleanup: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose()
})

test('only a local REPLY_IDENTITY_MISMATCH authentication error is an access denial', () => {
  expect(isAccessDenied(new ServerAuthenticationError({ reason: 'REPLY_IDENTITY_MISMATCH' }))).toBe(
    true,
  )
  for (const reason of ['REPLY_UNSIGNED', 'REPLY_INVALID_SIGNATURE', 'REPLY_UNBOUND'] as const) {
    expect(isAccessDenied(new ServerAuthenticationError({ reason }))).toBe(false)
  }
  expect(
    isAccessDenied(
      new RequestError(EnkakuErrors.params('REPLY_IDENTITY_MISMATCH', { message: 'remote code' })),
    ),
  ).toBe(false)
})

function scriptedHub(
  onAccessDenied?: () => Promise<boolean>,
  clientIdentity: SigningIdentity = randomIdentity(),
) {
  const identity = randomIdentity()
  let refuse = false
  const attempts: Array<{ rid: string; jti: string; iss: string }> = []
  const channel = Promise.withResolvers<string>()
  let unsigned = false
  let signer: SigningIdentity = identity
  let mixed = false
  let connections = 0
  let subscribes = 0
  const times: Array<number> = []
  let latest:
    | DirectTransports<AnyServerMessageOf<HubProtocol>, AnyClientMessageOf<HubProtocol>>
    | undefined
  const adapter = createHubLike({
    runtime: createRuntime(),
    localDID: randomIdentity().id,
    authenticatedHub: {
      identity: clientIdentity,
      getHubDID: () => identity.id,
      createTransport: () => {
        const wire = new DirectTransports<
          AnyServerMessageOf<HubProtocol>,
          AnyClientMessageOf<HubProtocol>
        >()
        latest = wire
        connections++
        cleanup.unshift(() => wire.dispose())
        void (async () => {
          for (;;) {
            const message = (await wire.server.read()).value
            if (message == null) return
            if (message.payload.typ === 'channel') channel.resolve(message.payload.rid)
            if (message.payload.typ !== 'request') continue
            if (!isSignedToken(message) || typeof message.payload.jti !== 'string')
              throw new Error('Expected signed request')
            const { rid, jti, iss } = message.payload
            attempts.push({ rid, jti, iss })
            if (refuse) {
              refuse = false
              await wire.server.write(
                createUnsignedToken({
                  payload: {
                    typ: 'error',
                    rid,
                    ...EnkakuErrors.params('DOCUMENT_MISSING'),
                    msg: 'Missing document',
                  },
                }),
              )
              continue
            }
            subscribes++
            times.push(performance.now())
            const payload = {
              typ: 'result' as const,
              rid: message.payload.rid,
              req: message.payload.jti,
              val: { subscribed: true, generation: String(subscribes) },
            }
            await wire.server.write(
              unsigned &&
                (!mixed ||
                  (message.payload.prc === 'hub/v1/subscribe' &&
                    message.payload.prm.topicID === 'B'.repeat(43)))
                ? createUnsignedToken({ payload })
                : await signer.signToken({ payload, embedLongForm: false }),
            )
          }
        })().catch(() => {})
        return wire.client
      },
    },
    onAccessDenied,
    backoffBaseMs: 20,
    backoffMaxMs: 40,
    backoffJitter: 0,
  })
  cleanup.push(() => adapter.dispose())
  return {
    adapter,
    subscribe: (topicID: string) => adapter.subscribe({ subscriberDID: 'ignored', topicID }),
    attempts,
    refuseNext: () => {
      refuse = true
    },
    deliver: async (topicID: string) => {
      const rid = await channel.promise
      await latest?.server.write(
        await identity.signToken({
          payload: {
            typ: 'receive',
            rid,
            val: { topicID, senderDID: identity.id, sequenceID: '1', payload: 'BQ==' },
          },
        }),
      )
    },
    disconnect: () => latest?.dispose(),
    changeSigner: (next: SigningIdentity = randomIdentity()) => {
      signer = next
    },
    setUnsigned: (value: boolean, partial = false) => {
      unsigned = value
      mixed = partial
    },
    connections: () => connections,
    subscribes: () => subscribes,
    times,
  }
}

test('direct subscribe rejects REPLY_UNSIGNED while the receive channel stays open', async () => {
  const f = scriptedHub()
  f.setUnsigned(true)
  await expect(f.subscribe('A'.repeat(43))).rejects.toBeInstanceOf(ServerAuthenticationError)
  expect(f.connections()).toBe(1)
})

for (const mixed of [false, true]) {
  test(`authentication failures back off and recover on replay (mixed: ${mixed})`, async () => {
    const f = scriptedHub()
    await f.subscribe('A'.repeat(43))
    await f.subscribe('B'.repeat(43))
    f.setUnsigned(true, mixed)
    await f.disconnect()
    await expect.poll(f.subscribes).toBeGreaterThanOrEqual(5)
    const fourth = f.times[3]
    const fifth = f.times[4]
    if (fourth == null || fifth == null) throw new Error('Missing replay attempts')
    expect(fifth - fourth).toBeGreaterThanOrEqual(19)
    const attempts = f.subscribes()
    f.setUnsigned(false)
    await expect.poll(f.subscribes).toBeGreaterThan(attempts)
    await expect(f.adapter.retryNow()).resolves.toBe(true)
  })
}

test('retryNow reports an authentication failure in retained topics', async () => {
  const f = scriptedHub()
  await f.subscribe('A'.repeat(43))
  await f.subscribe('B'.repeat(43))
  const failed = new Promise<void>((resolve) =>
    f.adapter.events?.on('status', (event) => {
      if (event.type === 'subscriptionFailed') resolve()
    }),
  )
  f.setUnsigned(true, true)
  await f.disconnect()
  await failed
  await setImmediate()
  await expect(f.adapter.retryNow()).resolves.toBe(false)
  f.setUnsigned(false)
  await expect(f.adapter.retryNow()).resolves.toBe(true)
})

for (const path of ['open', 'topic retry', 'retryNow'] as const) {
  test(`a local REPLY_IDENTITY_MISMATCH during ${path} runs host repair with receive still open`, async () => {
    let repairs = 0
    const f = scriptedHub(async () => {
      repairs++
      return false
    })
    await f.subscribe('A'.repeat(43))
    await f.subscribe('B'.repeat(43))
    if (path !== 'open') {
      const failed = new Promise<void>((resolve) =>
        f.adapter.events?.on('status', (event) => {
          if (event.type === 'subscriptionFailed') resolve()
        }),
      )
      f.setUnsigned(true, true)
      await f.disconnect()
      await failed
      await setImmediate()
    }
    f.setUnsigned(false)
    f.changeSigner()
    if (path === 'open') await f.disconnect()
    if (path === 'retryNow') await expect(f.adapter.retryNow()).resolves.toBe(false)
    await expect.poll(() => repairs).toBe(1)
    await expect(f.adapter.retryNow()).rejects.toBeInstanceOf(ServerAuthenticationError)
    expect(repairs).toBe(1)
  })
}

for (const reconnect of [false, true]) {
  test(`a direct authentication failure retains its topic for ${reconnect ? 'reconnect' : 'retryNow'}`, async () => {
    const f = scriptedHub()
    f.setUnsigned(true)
    await expect(f.subscribe('A'.repeat(43))).rejects.toBeInstanceOf(ServerAuthenticationError)
    const attempts = f.subscribes()
    f.setUnsigned(false)
    if (reconnect) await f.disconnect()
    await expect.poll(() => f.adapter.retryNow()).toBe(true)
    expect(f.subscribes()).toBeGreaterThan(attempts)
  })
}

test('a missing document is not an access denial', () => {
  expect(
    isAccessDenied(
      new RequestError(EnkakuErrors.params('DOCUMENT_MISSING', { message: 'Missing document' })),
    ),
  ).toBe(false)
})

test('a short reply from an unknown identity is not a mismatch', async () => {
  let repairs = 0
  const f = scriptedHub(async () => {
    repairs++
    return false
  })
  f.changeSigner(await deviceIdentity())
  await expect(f.subscribe('A'.repeat(43))).rejects.toMatchObject({
    code: 'EK09',
    data: { reason: 'REPLY_INVALID_SIGNATURE' },
  })
  expect(repairs).toBe(0)
})

test('a missing document recovers on the same live subscription connection', async () => {
  let repairs = 0
  const device = await deviceIdentity()
  const f = scriptedHub(async () => {
    repairs++
    return false
  }, device)
  const topicID = 'A'.repeat(43)
  await f.subscribe(topicID)
  const subscription = f.adapter.receive({ subscriberDID: 'ignored', topicID })
  const iterator = subscription[Symbol.asyncIterator]()
  const connections = f.connections()
  await f.subscribe('C'.repeat(43))
  f.refuseNext()
  await f.subscribe('B'.repeat(43))
  expect(f.attempts).toHaveLength(4)
  const [short, retry] = f.attempts.slice(2)
  if (short == null) throw new Error('Missing short request')
  expect(isShortPeer4DID(short.iss)).toBe(true)
  expect(retry).toEqual({ ...short, iss: device.longForm })
  const next = iterator.next()
  await f.deliver(topicID)
  expect((await next).value).toMatchObject({ topicID, payload: new Uint8Array([5]) })
  expect(f.connections()).toBe(connections)
  expect(repairs).toBe(0)
})
