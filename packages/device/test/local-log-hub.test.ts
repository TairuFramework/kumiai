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
