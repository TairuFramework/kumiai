import { createMemoryDeviceWorld } from '@kumiai/device-testing'
import { NotSubscribedError } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { createLocalLogHub } from '../src/local-log-hub.js'

async function fixture() {
  const storage = await createMemoryDeviceWorld().open()
  return (await storage.group(storage.base, 'owner')).localLog
}

const membership = { subscriberDID: 'reader', topicID: 'topic' }
const publication = {
  senderDID: 'writer',
  topicID: 'topic',
  payload: new Uint8Array([1]),
  retain: 'log' as const,
}

test.each([false, true])(
  'owner disposal during durable subscribe leaves no live or durable membership (write landed: %s)',
  async (landed) => {
    const store = await fixture()
    const entered = Promise.withResolvers<void>()
    const release = Promise.withResolvers<void>()
    const hub = createLocalLogHub({
      store: {
        ...store,
        async subscribe(input) {
          const generation = landed ? await store.subscribe(input) : undefined
          entered.resolve()
          await release.promise
          return generation ?? (await store.subscribe(input))
        },
      },
    })
    const owner = new AbortController()
    const error = new Error('disposed')
    const received = hub.receive(membership)
    const iterator = received[Symbol.asyncIterator]()
    const pendingMessage = iterator.next()
    const subscribing = hub.subscribe({ ...membership, ownerSignal: owner.signal })
    const rejected = expect(subscribing).rejects.toBe(error)
    await entered.promise
    owner.abort(error)
    release.resolve()
    await rejected
    await hub.publish(publication)
    received.return?.()
    expect(await pendingMessage).toEqual({ done: true, value: undefined })
    await expect(store.fetchTopic(membership)).rejects.toBeInstanceOf(NotSubscribedError)
  },
)

test('an old owner cannot release a replacement subscription', async () => {
  const store = await fixture()
  const hub = createLocalLogHub({ store })
  const old = new AbortController()
  const replacement = new AbortController()
  await hub.subscribe({ ...membership, ownerSignal: old.signal })
  await hub.subscribe({ ...membership, ownerSignal: replacement.signal })
  old.abort()
  await hub.unsubscribe?.({ ...membership, ownerSignal: old.signal })
  const received = hub.receive(membership)
  const next = received[Symbol.asyncIterator]().next()
  await hub.publish(publication)
  received.return?.()
  expect((await next).value?.payload).toEqual(publication.payload)
  expect((await store.fetchTopic(membership)).messages).toHaveLength(1)
  replacement.abort()
  await hub.unsubscribe?.({ ...membership, ownerSignal: replacement.signal })
  await expect(store.fetchTopic(membership)).rejects.toBeInstanceOf(NotSubscribedError)
})

test('old adapter owner release preserves a replacement durable generation', async () => {
  const store = await fixture()
  const original = createLocalLogHub({ store })
  const replacement = createLocalLogHub({ store })
  const owner = new AbortController()
  await original.subscribe({ ...membership, ownerSignal: owner.signal })
  await replacement.subscribe(membership)
  owner.abort()
  await original.unsubscribe?.({ ...membership, ownerSignal: owner.signal })
  await replacement.publish(publication)
  expect((await store.fetchTopic(membership)).messages).toHaveLength(1)
})
