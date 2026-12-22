import { Client, RequestError } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  AuthorizationDeniedError,
  HeadMismatchError,
  type HubProtocol,
  StaleViewError,
} from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { expect, onTestFinished, test, vi } from 'vitest'

import type { AuthorizeHook } from '../src/authorize.js'
import { createHub } from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'

const topicID = toB64U(new Uint8Array(32))
const internal = { code: 'EK01', reason: 'HANDLER_FAILED', message: 'Handler execution failed' }
const denied = { code: 'KM04', reason: 'AUTHORIZATION_DENIED', message: 'Host refused' }

function connect(authorize: AuthorizeHook = () => true) {
  const identity = randomIdentity()
  const transport = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const store = createMemoryStore()
  const hub = createHub({ identity, transport: transport.server, store, authorize })
  const client = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: identity.id,
    transport: transport.client,
  })
  onTestFinished(async () => {
    await hub.server.dispose()
    await transport.dispose()
  })
  return {
    store,
    publish: () => client.request('hub/v1/publish', { param: { topicID, payload: 'eA==' } }),
    subscribe: () => client.request('hub/v1/subscribe', { param: { topicID } }),
    receive: () =>
      client.createChannel('hub/v1/receive', { param: {}, signal: AbortSignal.timeout(2000) }),
  }
}

type Reply = { code: string; reason: string; message: string }

async function refusal(call: PromiseLike<unknown>, expected: Reply) {
  const error: unknown = await Promise.resolve(call).catch((cause: unknown) => cause)
  expect.assert(error instanceof RequestError)
  expect(error).toMatchObject(expected)
  expect(error.data).toStrictEqual({ reason: expected.reason })
  return error
}

test.each(['publish', 'receive'] as const)('%s forwards a public store error', async (action) => {
  const hub = connect()
  vi.spyOn(hub.store, action === 'publish' ? 'publish' : 'fetch').mockRejectedValue(
    new HeadMismatchError('Head moved'),
  )
  await refusal(hub[action](), { code: 'KM06', reason: 'HEAD_MISMATCH', message: 'Head moved' })
})

test.each(['publish', 'receive'] as const)('%s preserves the refusal text', async (action) => {
  const hub = connect(() => ({ allow: false, reason: denied.message }))
  await refusal(hub[action](), denied)
})

test('subscribe distinguishes topic denial', async () => {
  await refusal(connect(() => false).subscribe(), {
    code: 'KM04',
    reason: 'TOPIC_DENIED',
    message: 'Not authorized to subscribe to topic',
  })
})

test.each([new Error('SQLITE_BUSY: hub.db'), new StaleViewError('Private view')])(
  'publish hides $name',
  async (error) => {
    const hub = connect()
    vi.spyOn(hub.store, 'publish').mockRejectedValue(error)
    await refusal(hub.publish(), internal)
  },
)

test('authorize cannot relay a peer refusal', async () => {
  const peer = connect(() => ({ allow: false, reason: denied.message }))
  const error = await refusal(peer.publish(), denied)
  const hub = connect(() => {
    throw error
  })
  await refusal(hub.publish(), internal)
})

test('receive hides private store details', async () => {
  const hub = connect()
  vi.spyOn(hub.store, 'fetch').mockRejectedValue(new Error('SQLITE_BUSY: hub.db'))
  await refusal(hub.receive(), internal)
})

test('a store cannot relay a peer refusal', async () => {
  const peer = connect(() => ({ allow: false, reason: denied.message }))
  const error = await refusal(peer.publish(), denied)
  const hub = connect()
  vi.spyOn(hub.store, 'publish').mockRejectedValue(error)
  await refusal(hub.publish(), internal)
})

test('authorize can throw a local hub refusal', async () => {
  const hub = connect(() => {
    throw new AuthorizationDeniedError(denied.message)
  })
  await refusal(hub.publish(), denied)
})
