import { Client } from '@enkaku/client'
import { ClientTransport } from '@enkaku/http-fetch'
import { randomIdentity } from '@kokuin/token'
import { type HubProtocol, RetentionExceededError, TopicDeniedError } from '@kumiai/hub-protocol'
import {
  createHubTunnelTransport,
  type HubReceiveSubscription,
  type MailboxHub,
  type MailboxHubEvents,
} from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'
import { createRuntime } from '@sozai/runtime'
import { expect, test, vi } from 'vitest'

import { createHubLike } from '../src/hub-like.js'
import { createPeerScopedHubView } from '../src/peer-scoped-hub-view.js'
import { startTestRelay } from './support/relay.js'

const peerDID = randomIdentity().id
const request = { subscriberDID: peerDID, topicID: 'topic' }

function fixture(receive?: MailboxHub['receive']) {
  const events: MailboxHubEvents = new EventEmitter()
  const subscribe = vi.fn(async () => {})
  const hub: MailboxHub = {
    subscribe,
    publish: async () => ({ sequenceID: '1' }),
    receive: receive ?? (() => ({ async *[Symbol.asyncIterator]() {} })),
    events,
  }
  return { events, subscribe, hub }
}

test.each([new TopicDeniedError('denied'), new RetentionExceededError('too long')])(
  'subscribes again after the hub gave the topic up: $name',
  async (error) => {
    const { events, subscribe, hub } = fixture()
    const view = createPeerScopedHubView({ hub, peerDID })
    await view.subscribe(request)
    events.fire('status', { type: 'subscriptionFailed', topicID: 'topic', error })
    await view.subscribe(request)
    expect(subscribe).toHaveBeenCalledTimes(2)
    await view.subscribe(request)
    expect(subscribe).toHaveBeenCalledTimes(2)
  },
)

test('keeps the topic when the hub retries it or gives another one up', async () => {
  const { events, subscribe, hub } = fixture()
  const view = createPeerScopedHubView({ hub, peerDID })
  await view.subscribe(request)
  events.fire('status', { type: 'subscriptionFailed', topicID: 'topic', error: new Error('late') })
  events.fire('status', {
    type: 'subscriptionFailed',
    topicID: 'other',
    error: new TopicDeniedError('denied'),
  })
  await view.subscribe(request)
  expect(subscribe).toHaveBeenCalledOnce()
})

test('many views of one hub share one status listener', () => {
  const { events, hub } = fixture()
  for (let index = 0; index < 3; index++) createPeerScopedHubView({ hub, peerDID })
  expect(events.listenerCount('status')).toBe(1)
})

test('closes the inner subscription once', async () => {
  const subscriptionReturn = vi.fn()
  const iteratorReturn = vi.fn(async () => ({ done: true as const, value: undefined }))
  const { hub } = fixture(
    (): HubReceiveSubscription => ({
      [Symbol.asyncIterator]: () => ({
        next: () => new Promise(() => {}),
        return: iteratorReturn,
      }),
      return: subscriptionReturn,
    }),
  )
  const received = createPeerScopedHubView({ hub, peerDID }).receive({ subscriberDID: peerDID })
  await received[Symbol.asyncIterator]().return?.()
  received.return?.()
  expect(subscriptionReturn).toHaveBeenCalledOnce()
  expect(iteratorReturn).not.toHaveBeenCalled()
})

test.each(['iterator', 'subscription'] as const)(
  'a rejected inner return is handled when the %s closes',
  async (closer) => {
    const unhandled: Array<unknown> = []
    const listener = (reason: unknown) => {
      unhandled.push(reason)
    }
    process.on('unhandledRejection', listener)
    try {
      let closes = 0
      const inner = () => {
        closes++
        return Promise.reject(new Error('close failed'))
      }
      const { hub } = fixture(
        (): HubReceiveSubscription => ({
          [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}), return: inner }),
        }),
      )
      const received = createPeerScopedHubView({ hub, peerDID }).receive({
        subscriberDID: peerDID,
      })
      if (closer === 'iterator') await received[Symbol.asyncIterator]().return?.()
      else received.return?.()
      await new Promise<void>((resolve) => setImmediate(resolve))
      expect(closes).toBe(1)
      expect(unhandled).toEqual([])
    } finally {
      process.off('unhandledRejection', listener)
    }
  },
)

test('a new tunnel receives after the hub refused the topic of the previous one', async () => {
  const identity = randomIdentity()
  const remote = randomIdentity()
  const receiveTopicID = toB64U(new Uint8Array(32).fill(1))
  const sendTopicID = toB64U(new Uint8Array(32).fill(2))
  let allowed = true
  let subscribes = 0
  const relay = await startTestRelay({
    authorize: (request) => {
      if (request.action !== 'subscribe' || request.topicID !== receiveTopicID) return true
      subscribes++
      return allowed
    },
  })
  const clients: Array<Client<HubProtocol>> = []
  const connect = (owner: typeof identity) =>
    createHubLike({
      runtime: createRuntime(),
      localDID: owner.id,
      createClient: () => {
        const client = new Client<HubProtocol>({
          transport: new ClientTransport<HubProtocol>({ url: relay.url }),
          identity: owner,
          serverID: relay.identity.id,
        })
        if (owner === identity) clients.push(client)
        return client
      },
      backoffBaseMs: 20,
      backoffMaxMs: 20,
      backoffJitter: 0,
    })
  const hub = connect(identity)
  const remoteHub = connect(remote)
  const view = createPeerScopedHubView({ hub, peerDID: remote.id })
  const open = (sessionID: string) =>
    createHubTunnelTransport({
      hub: view,
      sessionID,
      localDID: identity.id,
      sendTopicID,
      receiveTopicID,
      reconnectTimeoutMs: 10_000,
    })
  const first = open('first')
  try {
    await view.subscribe({ subscriberDID: identity.id, topicID: receiveTopicID })
    await vi.waitFor(() => expect(hub.connected).toBe(true))
    const reading = first.read()
    const refused = expect(reading).rejects.toMatchObject({ data: { reason: 'TOPIC_DENIED' } })
    allowed = false
    await clients[0]?.dispose()
    await refused
    allowed = true
    const second = open('second')
    const sender = createHubTunnelTransport({
      hub: remoteHub,
      sessionID: 'second',
      localDID: remote.id,
      sendTopicID: receiveTopicID,
      receiveTopicID: sendTopicID,
    })
    const message = { header: {}, payload: { typ: 'test' } }
    await second.write(message)
    await sender.write(message)
    expect((await second.read()).value).toEqual(message)
    const before = subscribes
    await clients.at(-1)?.dispose()
    await vi.waitFor(() => expect(subscribes).toBe(before + 1), { timeout: 5000 })
    await second.dispose()
    await sender.dispose()
  } finally {
    await first.dispose().catch(() => {})
    await hub.dispose()
    await remoteHub.dispose()
    await relay.close()
  }
}, 15_000)
