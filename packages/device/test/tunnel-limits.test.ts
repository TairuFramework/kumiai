import { expect, test } from 'vitest'

import {
  createKeyedTunnelSlots,
  createTunnelBucket,
  createTunnelOpeningRate,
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

test('a bucket allows its burst and fills up with time', () => {
  let now = 0
  const bucket = createTunnelBucket({ burst: 2, perSecond: 2, now: () => now })
  const take = () => bucket.tryTake()
  expect([take(), take(), take()]).toEqual([true, true, false])
  now = 499
  expect(take()).toBe(false)
  now = 500
  expect([take(), take()]).toEqual([true, false])
  now = 60_000
  expect(bucket.isFull()).toBe(true)
  expect([take(), take(), take()]).toEqual([true, true, false])
})

test('one member gets 5 openings and then 1 each second', () => {
  let now = 0
  const rate = createTunnelOpeningRate({ now: () => now })
  const take = (count: number) =>
    Array.from({ length: count }, () => rate.tryTake('a')).filter(Boolean).length
  expect(take(10)).toBe(5)
  now = 999
  expect(take(1)).toBe(0)
  now = 1000
  expect(take(10)).toBe(1)
  now = 4000
  expect(take(10)).toBe(3)
})

test('the device gets 32 openings and then 3 each second', () => {
  let now = 0
  const rate = createTunnelOpeningRate({ now: () => now })
  const take = (from: number) =>
    Array.from({ length: 50 }, (_, index) => rate.tryTake(`${from + index}`)).filter(Boolean).length
  expect(take(0)).toBe(32)
  now = 1000
  expect(take(100)).toBe(3)
  now = 60_000
  expect(take(200)).toBe(32)
})

test('a refused opening takes nothing from the other bucket and full members are forgotten', () => {
  let now = 0
  const rate = createTunnelOpeningRate({ now: () => now })
  for (let index = 0; index < 100; index++) rate.tryTake('a')
  for (let index = 0; index < 27; index++) expect(rate.tryTake(`other ${index}`)).toBe(true)
  for (let index = 0; index < 100; index++) expect(rate.tryTake('b')).toBe(false)
  now = 2000
  expect([1, 2, 3, 4, 5, 6].map(() => rate.tryTake('b'))).toEqual([
    true,
    true,
    true,
    true,
    true,
    false,
  ])
  now = 60_000
  rate.tryTake('c')
  expect(rate.size()).toBe(1)
})
