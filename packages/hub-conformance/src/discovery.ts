import {
  AuthorizationDeniedError,
  RetentionExceededError,
  SubscriptionQuotaExceededError,
} from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import type { HubStoreConformanceParams } from './index.js'

export function testHubStoreDiscoveryConformance(params: HubStoreConformanceParams): void {
  test('discovery ownership persists and distinguishes disabled discovery', async () => {
    const store = await params.createStore()
    expect(await store.getDiscoveryOwner({ topicID: 'discovery' })).toBe(null)
    const input = { subscriberDID: 'owner', topicID: 'discovery', discovery: 'owner' as const }
    const generation = await store.subscribe(input)
    expect(await store.getDiscoveryOwner({ topicID: 'discovery' })).toBe('owner')
    expect(await store.subscribe(input)).not.toBe(generation)
    await store.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
    await store.subscribe(input)
    expect(await store.getSubscribers({ topicID: 'discovery' })).toEqual(['owner'])
    for (const discovery of ['other', 'owner'] as const) {
      await expect(
        store.subscribe({ subscriberDID: 'reader', topicID: 'discovery', discovery }),
      ).rejects.toThrow(new AuthorizationDeniedError('Not authorized to subscribe to topic'))
    }
    await store.unsubscribe(input)
    expect(await store.getDiscoveryOwner({ topicID: 'discovery' })).toBe('owner')
    await expect(
      store.subscribe({ subscriberDID: 'reader', topicID: 'discovery', discovery: 'other' }),
    ).rejects.toThrow(AuthorizationDeniedError)
    await store.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
    await store.subscribe({ subscriberDID: 'reader', topicID: 'unowned', discovery: 'other' })
  })

  test('claim removes other readers and their deliveries while preserving owner and log frames', async () => {
    const store = await params.createStore()
    await store.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
    params.setTime?.(1_000_000_000_000)
    const orphan = await store.publish({
      senderDID: 'sender',
      topicID: 'discovery',
      payload: new Uint8Array([1]),
      retain: 'mailbox',
    })
    const log = await store.publish({
      senderDID: 'sender',
      topicID: 'discovery',
      payload: new Uint8Array([2]),
      retain: 'log',
    })
    await store.subscribe({ subscriberDID: 'owner', topicID: 'discovery' })
    const shared = await store.publish({
      senderDID: 'sender',
      topicID: 'discovery',
      payload: new Uint8Array([3]),
      retain: 'mailbox',
    })
    await store.subscribe({ subscriberDID: 'reader', topicID: 'elsewhere' })
    const other = await store.publish({
      senderDID: 'sender',
      topicID: 'elsewhere',
      payload: new Uint8Array([4]),
      retain: 'mailbox',
    })
    await store.subscribe({ subscriberDID: 'owner', topicID: 'discovery', discovery: 'owner' })
    expect(await store.getSubscribers({ topicID: 'discovery' })).toEqual(['owner'])
    const reader = await store.fetch({ recipientDID: 'reader' })
    expect(reader.messages.map((message) => message.sequenceID)).toEqual([other.sequenceID])
    const owner = await store.fetch({ recipientDID: 'owner' })
    expect(owner.messages.map((message) => message.sequenceID)).toEqual([shared.sequenceID])
    if (params.maxSubscriptionsPerDID != null) {
      for (let index = 1; index < params.maxSubscriptionsPerDID; index++) {
        await store.subscribe({ subscriberDID: 'reader', topicID: `replacement-${index}` })
      }
    }
    const history = await store.fetchTopic({ subscriberDID: 'owner', topicID: 'discovery' })
    expect(history.messages.map((message) => message.sequenceID)).toEqual([log.sequenceID])
    if (params.setTime != null) {
      params.setTime(1_000_000_000_000 + (params.maxRetention + 1) * 1000)
      const purged = await store.purge({ olderThan: 0 })
      expect(purged).toContain(log.sequenceID)
      expect(purged).not.toContain(orphan.sequenceID)
    }
  })

  test('a claim exceeding retention records and removes nothing', async () => {
    const store = await params.createStore()
    await store.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
    await expect(
      store.subscribe({
        subscriberDID: 'owner',
        topicID: 'discovery',
        discovery: 'owner',
        retention: params.maxRetention + 1,
      }),
    ).rejects.toThrow(RetentionExceededError)
    expect(await store.getDiscoveryOwner({ topicID: 'discovery' })).toBe(null)
    expect(await store.getSubscribers({ topicID: 'discovery' })).toEqual(['reader'])
  })

  if (params.maxSubscriptionsPerDID != null) {
    test('a claim over quota neither records ownership nor removes readers', async () => {
      const store = await params.createStore()
      await store.subscribe({ subscriberDID: 'reader', topicID: 'discovery' })
      const queued = await store.publish({
        senderDID: 'sender',
        topicID: 'discovery',
        payload: new Uint8Array([1]),
        retain: 'mailbox',
      })
      for (let index = 0; index < (params.maxSubscriptionsPerDID ?? 0); index++) {
        await store.subscribe({ subscriberDID: 'owner', topicID: `held-${index}` })
      }
      await expect(
        store.subscribe({ subscriberDID: 'owner', topicID: 'discovery', discovery: 'owner' }),
      ).rejects.toThrow(SubscriptionQuotaExceededError)
      expect(await store.getDiscoveryOwner({ topicID: 'discovery' })).toBe(null)
      expect(await store.getSubscribers({ topicID: 'discovery' })).toEqual(['reader'])
      expect(
        (await store.fetch({ recipientDID: 'reader' })).messages.map(
          (message) => message.sequenceID,
        ),
      ).toEqual([queued.sequenceID])
    })
  }
}
