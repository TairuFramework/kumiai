import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'

import { createRateLimiter } from '../src/rateLimit.js'

describe('createRateLimiter', () => {
  beforeEach(() => {
    vi.useFakeTimers()
    vi.setSystemTime(0)
  })
  afterEach(() => {
    vi.useRealTimers()
  })

  test('allows up to burst then rejects', () => {
    const limiter = createRateLimiter({ rate: 1, burst: 3 })
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(false)
  })

  test('refills over time at the configured rate', () => {
    const limiter = createRateLimiter({ rate: 2, burst: 2 })
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(false)
    vi.advanceTimersByTime(1000)
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(false)
  })

  test('keys are independent', () => {
    const limiter = createRateLimiter({ rate: 1, burst: 1 })
    expect(limiter.tryConsume('a')).toBe(true)
    expect(limiter.tryConsume('a')).toBe(false)
    expect(limiter.tryConsume('b')).toBe(true)
  })

  test('evicts idle full buckets past the TTL, keeps buckets with spent tokens', () => {
    const limiter = createRateLimiter({ rate: 1, burst: 2, ttlMs: 1000 }) as ReturnType<
      typeof createRateLimiter
    > & { size(): number }

    for (let i = 0; i < 1025; i++) limiter.tryConsume(`k${i}`)
    vi.advanceTimersByTime(2000)
    limiter.tryConsume('trigger')
    expect(limiter.size()).toBeLessThan(1025)

    const l2 = createRateLimiter({ rate: 1, burst: 3, ttlMs: 1000 }) as ReturnType<
      typeof createRateLimiter
    > & { size(): number }
    for (let i = 0; i < 1025; i++) l2.tryConsume(`k${i}`)
    vi.advanceTimersByTime(500)
    l2.tryConsume('trigger')
    expect(l2.size()).toBe(1026)
  })

  test('preserves a spent bucket that is idle past the TTL but has not refilled to full', () => {
    const limiter = createRateLimiter({ rate: 0.001, burst: 10, ttlMs: 1000 }) as ReturnType<
      typeof createRateLimiter
    > & { size(): number }
    for (let i = 0; i < 1025; i++) limiter.tryConsume(`k${i}`)
    vi.advanceTimersByTime(5000)
    limiter.tryConsume('trigger')
    expect(limiter.size()).toBe(1026)
  })
})
