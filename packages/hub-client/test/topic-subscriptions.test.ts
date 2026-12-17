import { expect, test } from 'vitest'

import { createRequestPacer } from '../src/request-pacer.js'
import { TopicSubscriptions } from '../src/topic-subscriptions.js'

test('disconnected subscription maintenance defers to reconnect', async () => {
  const topics = new TopicSubscriptions({
    pacer: createRequestPacer({ rate: 18, burst: 40, monotonicNow: () => 0 }),
    signal: new AbortController().signal,
    getClient: () => null,
    getConnection: () => 0,
    isDisposed: () => false,
  })
  topics.retain('retained')
  topics.retain('removed')
  topics.release('removed')
  await expect(topics.resubscribe('retained')).resolves.toBeUndefined()
  await expect(topics.remove('removed')).resolves.toBeUndefined()
  expect(topics.topics()).toEqual(['retained'])
  await topics.drained()
})
