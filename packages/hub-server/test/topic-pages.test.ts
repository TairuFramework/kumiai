import { Client } from '@enkaku/client'
import type { AnyClientMessageOf, AnyServerMessageOf } from '@enkaku/protocol'
import { DirectTransports } from '@enkaku/transport'
import { nodeCrypto } from '@kokuin/crypto-node'
import { randomIdentity } from '@kokuin/token'
import type { FetchTopicParams, HubProtocol, HubStore } from '@kumiai/hub-protocol'
import { MAX_PAYLOAD_LENGTH } from '@kumiai/hub-protocol'
import { expect, onTestFinished, test } from 'vitest'

import type { AuthorizeHook } from '../src/authorize.js'
import { createHub } from '../src/hub.js'
import { createMemoryStore } from '../src/memoryStore.js'

const TOPIC = 'A'.repeat(43)

function setup(store: HubStore, authorize?: AuthorizeHook) {
  const transports = new DirectTransports<
    AnyServerMessageOf<HubProtocol>,
    AnyClientMessageOf<HubProtocol>
  >()
  const identity = randomIdentity({ crypto: nodeCrypto })
  const caller = randomIdentity()
  const hub = createHub({
    authorize,
    identity,
    store,
    transport: transports.server,
    signReply: true,
    purge: false,
  })
  const client = new Client<HubProtocol>({
    identity: caller,
    transport: transports.client,
    serverID: identity.id,
  })
  onTestFinished(async () => {
    await client.dispose()
    await hub.dispose()
    await transports.dispose()
  })
  return { client, did: caller.id }
}

test('bounds a signed page including encoded transitions and reads through exclusive batches', async () => {
  const base = createMemoryStore()
  const reads: Array<FetchTopicParams> = []
  const store: HubStore = {
    ...base,
    async fetchTopic(params) {
      reads.push(params)
      const result = await base.fetchTopic(params)
      return {
        ...result,
        messages: result.messages.map((message) => ({
          ...message,
          transition: {
            rotation: new Uint8Array(3072),
            handover: new Uint8Array(3072),
            delegation: new Uint8Array(3072),
          },
        })),
      }
    },
  }
  const { client, did } = setup(store, () => true)
  await base.subscribe({ subscriberDID: did, topicID: TOPIC })
  const expected: Array<string> = []
  for (let index = 0; index < 20; index++) {
    const { sequenceID } = await base.publish({
      senderDID: did,
      topicID: TOPIC,
      payload: new Uint8Array((MAX_PAYLOAD_LENGTH * 3) / 4),
      retain: 'log',
    })
    expected.push(sequenceID)
  }
  const seen: Array<string> = []
  let after: string | undefined
  while (true) {
    const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC, after } })
    expect((Buffer.byteLength(JSON.stringify(page)) * 7) / 3 + 65536).toBeLessThan(16 * 1024 * 1024)
    seen.push(...page.messages.map((message) => message.sequenceID))
    after = page.messages.at(-1)?.sequenceID
    if (after == null || after === page.head) break
  }
  expect(seen).toEqual(expected)
  expect(reads.every((read) => read.limit != null && read.limit <= 16)).toBe(true)
}, 60_000)

test('serves five hundred small frames with at most thirty two bounded store reads', async () => {
  const base = createMemoryStore()
  const reads: Array<FetchTopicParams> = []
  const { client, did } = setup(
    {
      ...base,
      fetchTopic: async (params) => {
        reads.push(params)
        return await base.fetchTopic(params)
      },
    },
    () => true,
  )
  await base.subscribe({ subscriberDID: did, topicID: TOPIC })
  for (let index = 0; index < 500; index++) {
    await base.publish({
      senderDID: did,
      topicID: TOPIC,
      payload: new Uint8Array([index % 256]),
      retain: 'log',
    })
  }
  const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
  expect(page.messages).toHaveLength(500)
  expect(page.messages.at(-1)?.sequenceID).toBe(page.head)
  expect(reads.length).toBeLessThanOrEqual(32)
  expect(reads.every((read) => read.limit != null && read.limit <= 16)).toBe(true)
})

for (const change of ['prune', 'publish', 'unsubscribe'] as const) {
  test(`keeps coherent metadata when a later batch encounters ${change}`, async () => {
    const base = createMemoryStore()
    let reads = 0
    const published: Array<string> = []
    let firstHead: string | null = null
    let firstOldest: string | null = null
    const { client, did } = setup(
      {
        ...base,
        fetchTopic: async (params) => {
          if (++reads === 2) {
            if (change === 'prune') {
              const before = published[20]
              if (before == null) throw new Error('Prune boundary missing')
              await base.trim({ topicID: TOPIC, before })
            }
            if (change === 'unsubscribe')
              await base.unsubscribe({ subscriberDID: did, topicID: TOPIC })
            if (change === 'publish')
              await base.publish({
                senderDID: did,
                topicID: TOPIC,
                payload: new Uint8Array([99]),
                retain: 'log',
              })
          }
          const result = await base.fetchTopic(params)
          if (reads === 1) {
            firstHead = result.head
            firstOldest = result.oldest
          }
          return result
        },
      },
      () => true,
    )
    await base.subscribe({ subscriberDID: did, topicID: TOPIC })
    for (let index = 0; index < 40; index++) {
      const result = await base.publish({
        senderDID: did,
        topicID: TOPIC,
        payload: new Uint8Array([index]),
        retain: 'log',
      })
      published.push(result.sequenceID)
    }
    const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
    if (change === 'publish') {
      expect(page.messages).toHaveLength(41)
      expect(page.head).toBe(page.messages.at(-1)?.sequenceID)
      expect(page.head).not.toBe(firstHead)
    } else {
      expect(page.messages).toHaveLength(16)
      expect(page).toMatchObject({ head: firstHead, oldest: firstOldest, gap: false })
      if (change === 'prune') {
        const next = await client.request('hub/v1/topic/fetch', {
          param: { topicID: TOPIC, after: page.messages.at(-1)?.sequenceID },
        })
        expect(next.gap).toBe(true)
        expect(next.messages.map((message) => message.sequenceID)).toEqual(published.slice(20))
      } else {
        await expect(
          client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } }),
        ).rejects.toMatchObject({ code: 'KM02', data: { reason: 'NOT_SUBSCRIBED' } })
      }
    }
  })
}

test('preserves the first batch gap when later batches have no gap', async () => {
  const store = createMemoryStore()
  const { client, did } = setup(store, () => true)
  await store.subscribe({ subscriberDID: did, topicID: TOPIC })
  const ids: Array<string> = []
  for (let index = 0; index < 40; index++) {
    ids.push(
      (
        await store.publish({
          senderDID: did,
          topicID: TOPIC,
          payload: new Uint8Array([index]),
          retain: 'log',
        })
      ).sequenceID,
    )
  }
  const before = ids[1]
  if (before == null) throw new Error('Prune boundary missing')
  await store.trim({ topicID: TOPIC, before })
  const page = await client.request('hub/v1/topic/fetch', { param: { topicID: TOPIC } })
  expect(page.gap).toBe(true)
  expect(page.messages.map((message) => message.sequenceID)).toEqual(ids.slice(1))
})
