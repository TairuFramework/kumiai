import { encodeEventFrame } from '@kumiai/broadcast'
import type { HubFetchTopicParams, HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { FakeHub } from '@kumiai/rpc-testing'
import { expect, test } from 'vitest'

import { encodeAppAAD } from '../src/app-aad.js'
import { APP_TOPIC_LABEL, commitTopic, protocolTopic } from '../src/topic.js'
import { publishCommit } from './fixtures/commits.js'
import { createFakeCrypto, fakeEpochSecret } from './fixtures/fake-crypto.js'
import { makeMLSPeer } from './fixtures/peer.js'

class BytePageHub extends FakeHub {
  pages: Array<HubFetchTopicResult> = []
  beforePage?: (params: HubFetchTopicParams) => Promise<void>

  async fetchTopic(params: HubFetchTopicParams): Promise<HubFetchTopicResult> {
    await this.beforePage?.(params)
    const page = await super.fetchTopic(params)
    let bytes = 0
    const messages = []
    for (const message of page.messages) {
      const size = message.payload.byteLength
      if (messages.length > 0 && bytes + size > 128) break
      messages.push(message)
      bytes += size
    }
    const result = { ...page, messages }
    this.pages.push(result)
    return result
  }
}

test('a peer catches up through byte-shortened commit pages in order', async () => {
  const hub = new BytePageHub()
  const recoverySecret = new Uint8Array(32).fill(41)
  const expected: Array<string> = []
  for (let epoch = 1; epoch <= 4; epoch++) {
    expected.push(
      (await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch })).sequenceID,
    )
  }
  const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
  try {
    await expect.poll(() => bob.mls.epoch()).toBe(5)
    expect(bob.mls.commits()).toBe(4)
    expect(hub.pages.flatMap((page) => page.messages.map((message) => message.sequenceID))).toEqual(
      expected,
    )
  } finally {
    await bob.peer.dispose()
  }
})

test('an app lane drains byte-shortened pages completely in order', async () => {
  const hub = new BytePageHub()
  const recoverySecret = new Uint8Array(32).fill(42)
  const topicID = protocolTopic({
    secret: fakeEpochSecret({ epoch: 1, label: APP_TOPIC_LABEL }),
    epoch: 1,
    protocol: 'chat',
  })
  const crypto = createFakeCrypto({ epoch: 1, localDID: 'alice' })
  const expected = Array.from({ length: 5 }, (_, index) => ({ index, text: 'a'.repeat(128) }))
  for (const data of expected) {
    const payload = await crypto.wrap({
      bytes: encodeEventFrame({ prc: 'chat/posted', data }),
      aad: encodeAppAAD({ topicID, intent: 'log' }),
    })
    await hub.publish({ senderDID: 'alice', topicID, payload, retain: 'log' })
  }
  const seen: Array<unknown> = []
  const bob = makeMLSPeer({
    hub,
    localDID: 'bob',
    recoverySecret,
    options: {
      handlers: {
        'chat/posted': (ctx: { data: unknown }) => {
          seen.push(ctx.data)
        },
      },
    },
  })
  try {
    await expect.poll(() => seen).toEqual(expected)
  } finally {
    await bob.peer.dispose()
  }
})

test('a byte-shortened commit walk cannot certify coverage before the later page returns', async () => {
  const hub = new BytePageHub()
  const recoverySecret = new Uint8Array(32).fill(43)
  await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 1 })
  await publishCommit({ hub, senderDID: 'alice', recoverySecret, epoch: 2 })
  const release = Promise.withResolvers<void>()
  let waiting = false
  hub.beforePage = async (params) => {
    if (params.topicID === commitTopic(recoverySecret) && params.after != null) {
      waiting = true
      await release.promise
    }
  }
  const bob = makeMLSPeer({ hub, localDID: 'bob', recoverySecret })
  try {
    await expect.poll(() => waiting).toBe(true)
    const dispatched = bob.peer
      .protocol('chat')
      .dispatch('chat/posted', { data: { text: 'after coverage' } })
    void dispatched.catch(() => {})
    await expect.poll(async () => (await bob.appOutbox.list()).length).toBe(1)
    expect(hub.published.filter((message) => message.senderDID === 'bob')).toEqual([])
    expect(bob.mls.epoch()).toBe(2)
    release.resolve()
    await dispatched
    await expect.poll(async () => await bob.appOutbox.list()).toEqual([])
    expect(bob.mls.epoch()).toBe(3)
    const published = hub.published.filter((message) => message.senderDID === 'bob')
    expect(published).toHaveLength(1)
    const frame = published[0]
    if (frame == null) throw new Error('Publication missing')
    expect(bob.crypto.frameEpoch(frame.payload)).toBe(3)
  } finally {
    release.resolve()
    await bob.peer.dispose()
  }
})
