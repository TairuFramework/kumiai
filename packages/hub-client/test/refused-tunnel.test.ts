import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { type OwnIdentity, randomIdentity } from '@kokuin/token'
import type { HubProtocol } from '@kumiai/hub-protocol'
import { createHubTunnelTransport, type HubTunnelTransportParams } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'
import { afterEach, expect, test, vi } from 'vitest'

import { createHubLike } from '../src/hub-like.js'
import { startTestRelay } from './support/relay.js'

const receiveTopicID = toB64U(new Uint8Array(32).fill(1))
const sendTopicID = toB64U(new Uint8Array(32).fill(2))
const message = { header: {}, payload: { typ: 'test' } }

const cleanups: Array<() => Promise<unknown>> = []
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {})
})

type OpenParams = {
  sessionID: string
  reconnectTimeoutMs?: number
  unsubscribeAfter?: Promise<void>
}

async function fixture() {
  const identity = randomIdentity()
  const remote = randomIdentity()
  let denyNext = false
  let onDenied = () => {}
  let subscribes = 0
  const relay = await startTestRelay({
    authorize: (request) => {
      if (request.action !== 'subscribe' || request.topicID !== receiveTopicID) return true
      subscribes++
      if (!denyNext) return true
      denyNext = false
      onDenied()
      return false
    },
  })
  cleanups.push(relay.close)
  const connect = (owner: OwnIdentity) => {
    const clients: Array<Client<HubProtocol>> = []
    const hub = createHubLike({
      runtime: createRuntime(),
      localDID: owner.id,
      createClient: () => {
        const client = new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({ url: relay.url }),
          identity: owner,
          serverID: relay.identity.id,
        })
        clients.push(client)
        return client
      },
      backoffBaseMs: 20,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
    cleanups.push(hub.dispose)
    return { hub, reconnect: () => clients.at(-1)?.dispose() }
  }
  const local = connect(identity)
  const other = connect(remote)
  const track = (params: Omit<HubTunnelTransportParams, 'sessionID'> & { sessionID: string }) => {
    const transport = createHubTunnelTransport(params)
    cleanups.push(() => transport.dispose())
    return transport
  }
  return {
    relay,
    hub: local.hub,
    reconnect: local.reconnect,
    subscribes: () => subscribes,
    denyNext: (listener = () => {}) => {
      denyNext = true
      onDenied = listener
    },
    open: ({ sessionID, reconnectTimeoutMs, unsubscribeAfter }: OpenParams) =>
      track({
        hub: {
          publish: local.hub.publish,
          subscribe: local.hub.subscribe,
          receive: local.hub.receive,
          events: local.hub.events,
          unsubscribe: async (params) => {
            await unsubscribeAfter
            await local.hub.unsubscribe?.(params)
          },
        },
        sessionID,
        localDID: identity.id,
        sendTopicID,
        receiveTopicID,
        reconnectTimeoutMs,
      }),
    send: async (sessionID: string) => {
      const sender = track({
        hub: other.hub,
        sessionID,
        localDID: remote.id,
        sendTopicID: receiveTopicID,
        receiveTopicID: sendTopicID,
      })
      await sender.write(message)
    },
  }
}

test('a tunnel opened after a refusal keeps its subscription', async () => {
  const f = await fixture()
  const released = Promise.withResolvers<void>()
  const first = f.open({
    sessionID: 'first',
    reconnectTimeoutMs: 10_000,
    unsubscribeAfter: released.promise,
  })
  await vi.waitFor(() => expect(f.subscribes()).toBe(1))
  await first.write(message)
  const refused = expect(first.read()).rejects.toMatchObject({ data: { reason: 'TOPIC_DENIED' } })
  f.denyNext()
  await f.reconnect()
  await refused
  const second = f.open({ sessionID: 'second', reconnectTimeoutMs: 10_000 })
  await second.write(message)
  released.resolve()
  await first.dispose().catch(() => {})
  await f.send('second')
  expect((await second.read()).value).toEqual(message)
  const before = f.subscribes()
  await f.reconnect()
  await vi.waitFor(() => expect(f.subscribes()).toBe(before + 1), { timeout: 5000 })
  expect(f.relay.requests).not.toContain('hub/v1/unsubscribe')
}, 15_000)

test('a tunnel that subscribes while another one is refused still receives', async () => {
  const f = await fixture()
  const released = Promise.withResolvers<void>()
  const first = f.open({
    sessionID: 'first',
    reconnectTimeoutMs: 10_000,
    unsubscribeAfter: released.promise,
  })
  await vi.waitFor(() => expect(f.subscribes()).toBe(1))
  await first.write(message)
  const refused = expect(first.read()).rejects.toMatchObject({ data: { reason: 'TOPIC_DENIED' } })
  const opened = Promise.withResolvers<ReturnType<typeof f.open>>()
  f.denyNext(() => opened.resolve(f.open({ sessionID: 'second' })))
  await f.reconnect()
  await refused
  const second = await opened.promise
  await second.write(message)
  released.resolve()
  await first.dispose().catch(() => {})
  await f.send('second')
  expect((await second.read()).value).toEqual(message)
  expect(f.relay.requests).not.toContain('hub/v1/unsubscribe')
}, 15_000)
