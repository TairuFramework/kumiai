import { DEFAULT_RATE_LIMITS } from '@kumiai/hub-server'
import { describe, expect, test } from 'vitest'

import { createRequestPacer, HUB_REQUEST_PACE } from '../src/request-pacer.js'

describe('createHubLike — request pacing', () => {
  // The hub counts publishes, subscribes and unsubscribes against one per-DID bucket and
  // refuses the excess; a device answering several sync sessions at once exceeds it.
  test('paces below the hub per-DID limit by default', () => {
    expect(HUB_REQUEST_PACE.rate).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.rate)
    expect(HUB_REQUEST_PACE.burst).toBeLessThan(DEFAULT_RATE_LIMITS.perDID.burst)
  })
})

// A fake clock advanced only by the injected one-argument sleep.
function createClock() {
  let at = 0
  const sleeps: Array<number> = []
  return {
    sleeps,
    monotonicNow: () => at,
    sleep: async (ms: number) => {
      sleeps.push(ms)
      at += ms
    },
  }
}

describe('createRequestPacer', () => {
  test('serves the burst at once, then waits for the refill', async () => {
    const clock = createClock()
    const pacer = createRequestPacer({ ...HUB_REQUEST_PACE, ...clock })
    for (let i = 0; i < HUB_REQUEST_PACE.burst; i++) {
      await pacer.acquire()
    }
    expect(clock.sleeps).toEqual([])
    await pacer.acquire()
    // ceil(1000 / 18)
    expect(clock.sleeps).toEqual([56])
  })

  test('serves callers in order, a request costing nothing included', async () => {
    const clock = createClock()
    const pacer = createRequestPacer({ rate: 1, burst: 1, ...clock })
    await pacer.acquire()
    const order: Array<string> = []
    await Promise.all([
      pacer.acquire(1).then(() => order.push('first')),
      pacer.acquire(0).then(() => order.push('free')),
      pacer.acquire(1).then(() => order.push('second')),
    ])
    expect(order).toEqual(['first', 'free', 'second'])
    expect(clock.sleeps).toEqual([1000, 1000])
  })

  test('a queued acquire rejects with the abort reason and the next is still served', async () => {
    let at = 0
    const wakes: Array<() => void> = []
    const pacer = createRequestPacer({
      rate: 1,
      burst: 1,
      monotonicNow: () => at,
      sleep: (ms) =>
        new Promise<void>((resolve) =>
          wakes.push(() => {
            at += ms
            resolve()
          }),
        ),
    })
    await pacer.acquire()
    const controller = new AbortController()
    const reason = new Error('disposed')
    const aborted = pacer.acquire(1, controller.signal)
    const next = pacer.acquire(1)
    controller.abort(reason)
    await expect(aborted).rejects.toBe(reason)
    wakes.shift()?.()
    await next
  })
})
