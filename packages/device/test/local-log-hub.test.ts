import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { testLogHubConformance } from '@kumiai/hub-conformance'
import { expect, test } from 'vitest'

import { createLocalLogHub } from '../src/local-log-hub.js'

testLogHubConformance({
  label: 'device local log',
  maxDepth: 3,
  maxRetention: 5,
  unsupportedChain: true,
  supportsInfo: true,
  createHub: async (localLog) => {
    const s = await createMemoryDeviceWorld({ localLog }).open()
    return createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  },
})

test('restart preserves log positions', async () => {
  const world = createMemoryDeviceWorld()
  const first = await world.open()
  const hub = createLocalLogHub({ store: (await first.group(first.base, 'g')).localLog })
  const member = { subscriberDID: 'reader', topicID: 'topic' }
  await hub.subscribe(member)
  const published = await hub.publish({
    senderDID: 'writer',
    topicID: 'topic',
    payload: new Uint8Array([1]),
    retain: 'log',
  })
  const second = await world.open()
  const reopened = createLocalLogHub({ store: (await second.group(second.base, 'g')).localLog })
  expect((await reopened.fetchTopic(member)).messages[0]?.sequenceID).toBe(published.sequenceID)
})

test('receive filters topics', async () => {
  const s = await createMemoryDeviceWorld().open()
  const hub = createLocalLogHub({ store: (await s.group(s.base, 'g')).localLog })
  await hub.subscribe({ subscriberDID: 'reader', topicID: 'a' })
  await hub.subscribe({ subscriberDID: 'reader', topicID: 'b' })
  const receive = hub.receive({ subscriberDID: 'reader', topicID: 'a' })
  await hub.publish({ senderDID: 'writer', topicID: 'b', payload: new Uint8Array([2]) })
  await hub.publish({ senderDID: 'writer', topicID: 'a', payload: new Uint8Array([1]) })
  expect((await receive[Symbol.asyncIterator]().next()).value?.topicID).toBe('a')
  receive.return?.()
})

test('failed unsubscribe preserves abort cleanup', async () => {
  const s = await createMemoryDeviceWorld().open()
  const store = (await s.group(s.base, 'g')).localLog
  let attempts = 0
  const hub = createLocalLogHub({
    store: {
      ...store,
      unsubscribe: async (p) => {
        attempts++
        if (attempts === 1) throw new Error('offline')
        return store.unsubscribe(p)
      },
    },
  })
  const owner = new AbortController()
  const member = { subscriberDID: 'reader', topicID: 'a', ownerSignal: owner.signal }
  await hub.subscribe(member)
  await expect(hub.unsubscribe?.(member)).rejects.toThrow('offline')
  owner.abort()
  await new Promise((resolve) => setTimeout(resolve, 0))
  expect(attempts).toBe(2)
})
