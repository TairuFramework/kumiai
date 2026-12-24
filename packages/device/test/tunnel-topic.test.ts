import { RequestError } from '@enkaku/client'
import {
  AuthorizationDeniedError,
  RateLimitedError,
  RetentionExceededError,
  TopicDeniedError,
} from '@kumiai/hub-protocol'
import type { CodedError } from '@sozai/error'
import { expect, test, vi } from 'vitest'

import { isFinalHubError, openTunnelTopic } from '../src/tunnel-topic.js'
import { createTunnelHub } from './fixtures/tunnel-hub.js'

const DID = 'did:example:alice'
const PEER = 'did:example:bob'

function setup() {
  const hub = createTunnelHub()
  const received: Array<string> = []
  const onMessage = vi.fn((message: { sequenceID: string }) => {
    received.push(message.sequenceID)
  })
  const onFailed = vi.fn()
  const open = () =>
    openTunnelTopic({ hub: hub.connect(DID), localDID: DID, topicID: 'topic', onMessage, onFailed })
  const message = (sequenceID: string) => ({
    sequenceID,
    senderDID: PEER,
    topicID: 'topic',
    payload: new Uint8Array([1]),
  })
  return { hub, received, onMessage, onFailed, open, message }
}

test('a message that arrives before the subscription has returned is received', async () => {
  const f = setup()
  const taken = Promise.withResolvers<void>()
  const peer = f.hub.connect(PEER)
  const connect = f.hub.connect(DID)
  const topic = openTunnelTopic({
    hub: {
      ...connect,
      subscribe: async (params) => {
        await connect.subscribe(params)
        await taken.promise
      },
    },
    localDID: DID,
    topicID: 'topic',
    onMessage: f.onMessage,
    onFailed: f.onFailed,
  })
  await vi.waitFor(() => expect(f.hub.topics(DID)).toEqual(['topic']))
  await peer.publish({ senderDID: PEER, topicID: 'topic', payload: new Uint8Array([1]) })
  await vi.waitFor(() => expect(f.received).toHaveLength(1))
  expect(f.hub.acknowledged).toEqual(f.received)
  taken.resolve()
  await topic.ready
  await topic.release()
  expect(f.hub.held()).toBe(0)
})

test.each(['before', 'during', 'after'] as const)(
  'a release %s the subscription unsubscribes once',
  async (moment) => {
    const f = setup()
    const entered = Promise.withResolvers<void>()
    const gate = Promise.withResolvers<void>()
    f.hub.beforeSubscribe = async () => {
      entered.resolve()
      if (moment !== 'after') await gate.promise
    }
    const topic = f.open()
    if (moment === 'during') await entered.promise
    if (moment === 'after') await topic.ready
    const released = topic.release()
    expect(topic.release()).toBe(released)
    f.hub.deliver(f.message('late'))
    gate.resolve()
    await released
    expect(f.hub.count('unsubscribe', DID)).toBe(1)
    expect(f.hub.held()).toBe(0)
    expect(f.received).toEqual([])
    expect(f.onFailed).not.toHaveBeenCalled()
  },
)

test('a refused topic rejects and can still be released', async () => {
  const f = setup()
  const error = new TopicDeniedError()
  f.hub.beforeSubscribe = async () => {
    throw error
  }
  const topic = f.open()
  await expect(topic.ready).rejects.toBe(error)
  await topic.release()
  expect(f.hub.held()).toBe(0)
})

test('a topic refused after a reconnect fails once and other failures are left to the adapter', async () => {
  const f = setup()
  const topic = f.open()
  await topic.ready
  const refuse = (error: Error, topicID = 'topic') =>
    f.hub.fire({ type: 'subscriptionFailed', topicID, error })
  refuse(new Error('connection lost'))
  refuse(new TopicDeniedError(), 'other')
  expect(f.onFailed).not.toHaveBeenCalled()
  const error = new RetentionExceededError()
  refuse(error)
  refuse(new TopicDeniedError())
  expect(f.onFailed.mock.calls).toEqual([[error]])
  await topic.release()
  expect(f.hub.events.listenerCount('status')).toBe(0)
})

test('a receiver that ends by itself fails the topic', async () => {
  const f = setup()
  const topic = f.open()
  await topic.ready
  f.hub.endReceivers(DID)
  await vi.waitFor(() => expect(f.onFailed).toHaveBeenCalledOnce())
  expect(f.onFailed.mock.calls[0]?.[0]).toMatchObject({ reason: 'HUB_RECEIVE_ENDED' })
  await topic.release()
})

test('a throwing listener does not stop the topic', async () => {
  const f = setup()
  f.onMessage.mockImplementationOnce(() => {
    throw new Error('broken')
  })
  const topic = f.open()
  await topic.ready
  f.hub.deliver(f.message('1'))
  f.hub.deliver(f.message('2'))
  await vi.waitFor(() => expect(f.received).toEqual(['2']))
  expect(f.hub.acknowledged).toEqual(['1', '2'])
  await topic.release()
})

test('a release never rejects', async () => {
  const f = setup()
  f.hub.beforeUnsubscribe = async () => {
    throw new Error('connection lost')
  }
  const topic = f.open()
  await topic.ready
  await expect(topic.release()).resolves.toBeUndefined()
})

const refusals = [new TopicDeniedError(), new RetentionExceededError()]
const remote = (error: CodedError) =>
  new RequestError({ code: error.code, message: error.message, data: { reason: error.reason } })

test.each([...refusals, new AuthorizationDeniedError()])('%s is final in both forms', (error) => {
  expect(isFinalHubError(error)).toBe(true)
  expect(isFinalHubError(remote(error))).toBe(true)
})

test('other failures of a hub are not final', () => {
  for (const error of [
    new Error('connection lost'),
    new RequestError({ code: 'EK02', message: 'Denied', data: { reason: 'ACCESS_DENIED' } }),
    remote(new RateLimitedError()),
    new Error('wrapped', { cause: new TopicDeniedError() }),
  ])
    expect(isFinalHubError(error)).toBe(false)
})

test.each(refusals)(
  'a topic refused after a reconnect by the server fails: %s',
  async (refusal) => {
    const f = setup()
    const topic = f.open()
    await topic.ready
    const error = remote(refusal)
    f.hub.fire({ type: 'subscriptionFailed', topicID: 'topic', error })
    expect(f.onFailed.mock.calls).toEqual([[error]])
    await topic.release()
  },
)

test('a receiver that fails to return does not stop the release', async () => {
  const hub = createTunnelHub()
  const link = hub.connect(DID)
  const failing = {
    ...link,
    receive: (params: Parameters<typeof link.receive>[0]) => ({
      ...link.receive(params),
      return: () => {
        throw new Error('The receiver cannot return')
      },
    }),
  }
  const topic = openTunnelTopic({
    hub: failing,
    localDID: DID,
    topicID: 'topic',
    onMessage: () => {},
    onFailed: () => {},
  })
  await topic.ready
  await Promise.all([topic.release(), topic.release()])
  expect(hub.count('unsubscribe', DID)).toBe(1)
  expect(hub.topics(DID)).toEqual([])
})
