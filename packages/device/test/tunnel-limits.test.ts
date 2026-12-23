import { expect, test } from 'vitest'

import {
  createKeyedTunnelSlots,
  createTunnelRate,
  createTunnelSlots,
} from '../src/tunnel-limits.js'

const { signal } = new AbortController()

test('waiting callers get a free slot in order', async () => {
  const slots = createTunnelSlots(1)
  const order: Array<string> = []
  const release = await slots.take(signal)
  const second = slots.take(signal).then((release) => {
    order.push('second')
    return release
  })
  const third = slots.take(signal).then((release) => {
    order.push('third')
    return release
  })
  expect(slots.tryTake()).toBeNull()
  release()
  ;(await second)()
  ;(await third)()
  expect(order).toEqual(['second', 'third'])
  expect(slots.tryTake()).not.toBeNull()
})

test('an aborted caller leaves the queue and its place goes to the next one', async () => {
  const slots = createTunnelSlots(1)
  const release = await slots.take(signal)
  const controller = new AbortController()
  const reason = new Error('gave up')
  const aborted = slots.take(controller.signal)
  const next = slots.take(signal)
  controller.abort(reason)
  await expect(aborted).rejects.toBe(reason)
  await expect(slots.take(controller.signal)).rejects.toBe(reason)
  release()
  expect(await next).toBeTypeOf('function')
  expect(slots.tryTake()).toBeNull()
})

test('a slot released twice frees one place', () => {
  const slots = createTunnelSlots(2)
  const first = slots.tryTake()
  slots.tryTake()
  first?.()
  first?.()
  expect(slots.tryTake()).not.toBeNull()
  expect(slots.tryTake()).toBeNull()
})

test('keyed slots count each key and forget keys without places', () => {
  const slots = createKeyedTunnelSlots(2)
  const releases = [slots.tryTake('a'), slots.tryTake('a'), slots.tryTake('b')]
  expect(releases).not.toContain(null)
  expect(slots.tryTake('a')).toBeNull()
  releases[0]?.()
  releases[0]?.()
  const again = slots.tryTake('a')
  expect(again).not.toBeNull()
  expect(slots.tryTake('a')).toBeNull()
  for (const release of [...releases, again]) release?.()
  expect(slots.size()).toBe(0)
})

test('a rate allows its limit in each window for each key', () => {
  let now = 0
  const rate = createTunnelRate({ limit: 2, windowMs: 1000, now: () => now })
  expect([rate.allows('a'), rate.allows('a'), rate.allows('a')]).toEqual([true, true, false])
  expect(rate.allows('b')).toBe(true)
  now = 999
  expect(rate.allows('a')).toBe(false)
  now = 1000
  expect(rate.allows('a')).toBe(true)
  now = 5000
  rate.prune()
  expect(rate.size()).toBe(0)
})
