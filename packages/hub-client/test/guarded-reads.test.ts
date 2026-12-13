import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { randomIdentity } from '@kokuin/token'
import {
  type HubProtocol,
  hubErrorCodeOf,
  hubErrorFromCode,
  hubProtocol,
  hubRetryKind,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import { createHub, createMemoryStore } from '@kumiai/hub-server'
import { createValidator } from '@sozai/schema'
import { expect, test, vi } from 'vitest'

import { HubClient } from '../src/client.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'

const chainID = 'C'.repeat(43)
const topicID = 'T'.repeat(43)

test.each([false, true])(
  'bound read guards fail before proof hooks or storage effects',
  async (differentChain) => {
    const base = createMemoryStore()
    const inlineProofs = vi.fn(base.recordProof)
    const frameReads = vi.fn(base.fetchTopic)
    const subscriptionWrites = vi.fn(base.subscribe)
    const hooks = vi.fn(() => true)
    const transports = new DirectTransports<
      AnyServerMessageOf<HubProtocol>,
      AnyClientMessageOf<HubProtocol>
    >()
    const identity = randomIdentity()
    const server = randomIdentity()
    const hub = createHub({
      identity: server,
      transport: transports.server,
      store: {
        ...base,
        recordProof: inlineProofs,
        fetchTopic: frameReads,
        subscribe: subscriptionWrites,
        getTopicBinding: async () =>
          differentChain ? { chainID: 'D'.repeat(43), kind: 'member' } : null,
      },
      authorize: hooks,
      purge: false,
    })
    const client = new HubClient({
      client: new Client<HubProtocol>({
        identity,
        serverID: server.id,
        transport: transports.client,
      }),
    })
    const params = { topicID, requireBound: chainID, proof: 'invalid-inline-proof' }
    try {
      await expect(client.fetchTopic(params)).rejects.toMatchObject({ code: 'HUB_TOPIC_NOT_BOUND' })
      await expect(client.subscribe(params)).rejects.toMatchObject({ code: 'HUB_TOPIC_NOT_BOUND' })
      expect({
        hooks: hooks.mock.calls.length,
        inlineProofs: inlineProofs.mock.calls.length,
        frameReads: frameReads.mock.calls.length,
        subscriptionWrites: subscriptionWrites.mock.calls.length,
      }).toEqual({ hooks: 0, inlineProofs: 0, frameReads: 0, subscriptionWrites: 0 })
    } finally {
      await client.dispose()
      await hub.server.dispose()
      await transports.dispose()
    }
  },
)

test('guard schema limits and errors round trip', () => {
  for (const procedure of ['hub/v1/topic/fetch', 'hub/v1/subscribe'] as const) {
    const validate = createValidator(hubProtocol[procedure].param)
    for (const requireBound of ['', 'short', 'A'.repeat(44), '!'.repeat(43), 3]) {
      expect(validate({ topicID, requireBound }).issues).toBeDefined()
    }
    expect(validate({ topicID, requireBound: chainID }).issues).toBeUndefined()
  }
  const code = hubErrorCodeOf(new TopicNotBoundError('guard failed'))
  expect(code).toBe('HUB_TOPIC_NOT_BOUND')
  expect(hubRetryKind('HUB_TOPIC_NOT_BOUND')).toBe('conditional')
  expect(hubErrorFromCode({ code: 'HUB_TOPIC_NOT_BOUND', message: 'guard failed' })).toBeInstanceOf(
    TopicNotBoundError,
  )
})

test('guard survives reconnect and stale view refresh', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const client = new Client<HubProtocol>({
    identity: randomIdentity(),
    transport: transports.client,
  })
  const request = vi.spyOn(client, 'request').mockImplementation(() => {
    throw new Error('connection lost')
  })
  let connection = 0
  const topics = new TopicSubscriptions({
    getClient: () => client,
    getConnection: () => connection,
    isDisposed: () => false,
    signal: new AbortController().signal,
    pacer: { acquire: async () => {} },
  })
  try {
    await topics.subscribe(topicID, { requireBound: chainID })
    topics.retain(topicID)
    connection++
    await expect(topics.resubscribe(topicID)).rejects.toThrow('connection lost')
    expect(request).toHaveBeenCalledTimes(2)
    for (const [, options] of request.mock.calls)
      expect(options?.param).toMatchObject({ topicID, requireBound: chainID })
  } finally {
    await client.dispose()
    await transports.dispose()
  }
})
