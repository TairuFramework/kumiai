import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams } from '@kumiai/hub-tunnel'
import { afterEach, expect, onTestFinished, test, vi } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { bindControlBatch } from '../src/control-batch.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { createFakeCrypto, FAKE_BASE_SECRET, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { FakeHub } from './fixtures/fake-hub.js'
import { createMemoryGroupMLS } from './fixtures/memory-group-mls.js'
import { makeMLSPeer } from './fixtures/peer.js'

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

test('retryAppDelivery pulls and delivers after startup control fetches were rate limited', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const hub = new FakeHub()
  const appTopic = protocolTopic({
    secret: fakeEpochSecret(1, APP_TOPIC_LABEL),
    epoch: 1,
    protocol: 'chat',
  })
  const sender = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  await hub.publish({
    senderDID: 'alice',
    topicID: appTopic,
    retain: 'log',
    payload: await sender.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data: { text: 'hello' } }),
      aad: encodeAppAAD({ topicID: appTopic, intent: 'log' }),
    }),
  })
  // Every pull is refused until the window reopens, as a rate-limiting hub does.
  let limited = true
  const fetches: Array<{ topicID: string; limited: boolean }> = []
  const fetchTopic = hub.fetchTopic.bind(hub)
  vi.spyOn(hub, 'fetchTopic').mockImplementation(async (params: HubFetchTopicParams) => {
    fetches.push({ topicID: params.topicID, limited })
    if (limited) throw new Error('Transport request failed with status 429')
    return fetchTopic(params)
  })
  const mls = createMemoryGroupMLS({ recoverySecret: FAKE_BASE_SECRET, localDID: 'bob' })
  bindControlBatch(mls, {
    key: mls.control().key,
    run: async () => {
      throw new Error('No control frame should need preparation')
    },
  })
  const seen: Array<string> = []
  const bob = makeMLSPeer(hub, 'bob', FAKE_BASE_SECRET, {
    mls,
    handlers: {
      'chat/posted': ({ data }: { data: { text: string } }) => {
        seen.push(data.text)
      },
    },
  })
  onTestFinished(async () => {
    await bob.peer.dispose()
    await bob.peer.drained()
  })
  const control = commitTopic(FAKE_BASE_SECRET)
  const [startup] = await Promise.allSettled([bob.peer.replay()])
  // Startup settles either way; a started peer has also had its app pull refused.
  await vi.waitFor(
    () => {
      expect(
        fetches.some((fetch) => fetch.topicID === control && fetch.limited),
        'startup control fetch was rate limited',
      ).toBe(true)
      if (startup?.status === 'fulfilled')
        expect(fetches.some((fetch) => fetch.topicID === appTopic && fetch.limited)).toBe(true)
    },
    { interval: 0 },
  )
  expect(seen).toEqual([])

  limited = false
  const before = fetches.length
  await bob.peer.retryAppDelivery()
  // Only zero-delay timers run: every control-fetch and pull backoff stays armed.
  await vi.waitFor(
    async () => {
      await vi.advanceTimersByTimeAsync(0)
      const after = fetches.slice(before)
      expect(
        after.some((fetch) => fetch.topicID === control),
        'the host retry fetches control despite its backoff',
      ).toBe(true)
      expect(
        after.some((fetch) => fetch.topicID === appTopic),
        'the host retry issues an app pull',
      ).toBe(true)
      expect(seen, 'the retained app frame is delivered').toEqual(['hello'])
    },
    { interval: 0 },
  )
  expect(startup?.status, 'a rate-limited startup is not a failed peer').toBe('fulfilled')
})
