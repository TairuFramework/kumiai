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
const owningChainID = 'D'.repeat(43)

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
          differentChain ? { chainID: owningChainID, kind: 'member' } : null,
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
      for (const operation of [() => client.fetchTopic(params), () => client.subscribe(params)]) {
        const error = await operation().catch((error: unknown) => error)
        expect(error).toMatchObject({
          code: 'HUB_TOPIC_NOT_BOUND',
          message: 'Topic is not bound to the expected chain',
        })
        expect(error).toHaveProperty('data', {})
        const disclosure = JSON.stringify(error)
        for (const value of [owningChainID, 'member', 'frames']) {
          expect(disclosure).not.toContain(value)
        }
      }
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

test('conflicting explicit guards reject without changing retained subscriptions', async () => {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const server = randomIdentity()
  const client = new Client<HubProtocol>({
    identity: randomIdentity(),
    serverID: server.id,
    transport: transports.client,
  })
  const request = vi.spyOn(client, 'request')
  const proof = vi.fn(async () => 'retained-proof')
  const topics = new TopicSubscriptions({
    getClient: () => client,
    getConnection: () => 0,
    isDisposed: () => false,
    signal: new AbortController().signal,
    pacer: { acquire: async () => {} },
  })
  const serving = (async () => {
    for await (const message of transports.server) {
      if (message.payload.typ !== 'request') continue
      await transports.server.write(
        await server.signToken({
          payload: {
            typ: 'result',
            rid: message.payload.rid,
            val: { subscribed: true, generation: '1' },
          },
        }),
      )
    }
  })()
  try {
    await expect(topics.subscribe(topicID, { requireBound: chainID, proof })).resolves.toBe(true)
    await expect(topics.subscribe(topicID, { requireBound: owningChainID })).rejects.toBeInstanceOf(
      TopicNotBoundError,
    )
    expect(() => topics.retain(topicID, { requireBound: owningChainID })).toThrow(
      TopicNotBoundError,
    )
    expect(request).toHaveBeenCalledTimes(1)
    expect(proof).toHaveBeenCalledTimes(1)
    await expect(topics.subscribe(topicID)).resolves.toBe(true)
    await topics.resubscribe(topicID)
    expect(request).toHaveBeenCalledTimes(3)
    expect(request.mock.calls.map(([, options]) => options?.param)).toEqual([
      { topicID, requireBound: chainID, retention: undefined, proof: 'retained-proof' },
      { topicID, requireBound: chainID, retention: undefined },
      { topicID, requireBound: chainID, retention: undefined },
    ])
    expect(proof).toHaveBeenCalledTimes(1)
    expect(topics.release(topicID)).toBe(false)
    expect(topics.release(topicID)).toBe(true)
  } finally {
    await client.dispose()
    await transports.dispose()
    await serving
  }
})
