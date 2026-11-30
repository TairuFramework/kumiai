import { expect, test, vi } from 'vitest'

import { createHubConnection, createMailboxScenario, createRecoveryClock } from '../src/testing.js'
import { DurableFakeHub } from './fixtures/durable-fake-hub.js'
import { FakeHub } from './fixtures/fake-hub.js'

test('connections delegate through a frozen hub without extending it', async () => {
  const supplied = Object.freeze(new FakeHub())
  const { hub, disconnect } = createHubConnection({ hub: supplied })
  await hub.subscribe({ subscriberDID: 'did:key:reader', topicID: 'chat' })
  const stream = hub.receive({ subscriberDID: 'did:key:reader' })
  const next = stream[Symbol.asyncIterator]().next()
  await hub.publish({ senderDID: 'did:key:sender', topicID: 'chat', payload: new Uint8Array([7]) })
  expect((await next).value?.payload).toEqual(new Uint8Array([7]))
  await disconnect()
  expect(await stream[Symbol.asyncIterator]().next()).toMatchObject({ done: true })
  expect(hub).not.toBe(supplied)
})

test('mailbox redelivery preserves unacked ordering with a frozen mailbox', async () => {
  const inner = new DurableFakeHub()
  const mailbox = Object.freeze(inner)
  const { hub, redeliver } = createMailboxScenario({
    mailbox,
    redeliver: () => inner.redeliver('did:key:reader'),
  })
  await hub.subscribe({ subscriberDID: 'did:key:reader', topicID: 'chat' })
  const stream = hub.receive({ subscriberDID: 'did:key:reader' })
  const iterator = stream[Symbol.asyncIterator]()
  for (const value of [1, 2]) {
    await hub.publish({
      senderDID: 'did:key:sender',
      topicID: 'chat',
      payload: new Uint8Array([value]),
    })
  }
  const first = (await iterator.next()).value
  const second = (await iterator.next()).value
  await stream.ack?.(first.sequenceID)
  redeliver()
  expect((await iterator.next()).value.sequenceID).toBe(second.sequenceID)
  stream.return?.()
})

test('recovery clock advances deadlines while preserving transport scheduling', async () => {
  const clock = createRecoveryClock({
    install: () => vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] }),
    restore: () => vi.useRealTimers(),
    interceptTimeout: (schedule) => {
      const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(schedule)
      return () => spy.mockRestore()
    },
    advance: async (ms) => {
      await vi.advanceTimersByTimeAsync(ms)
    },
  })
  try {
    const order: Array<string> = []
    setTimeout(() => order.push('deadline'), 100)
    await new Promise<void>((resolve) =>
      setTimeout(() => {
        order.push('transport')
        resolve()
      }, 0),
    )
    expect(order).toEqual(['transport'])
    await clock.advance(100)
    expect(order).toEqual(['transport', 'deadline'])
  } finally {
    clock.dispose()
  }
})
