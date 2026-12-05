import type { Now } from '@sozai/runtime'

export type RateLimitConfig = {
  rate: number
  burst: number
  ttlMs?: number
}

export type RateLimiter = {
  tryConsume(key: string): boolean
  size(): number
}

type Bucket = {
  tokens: number
  lastRefill: number
}

const PRUNE_AT = 1024

type RefilledTokensParams = {
  bucket: Bucket
  now: number
  rate: number
  burst: number
}

function refilledTokens({ bucket, now, rate, burst }: RefilledTokensParams): number {
  const elapsedSeconds = (now - bucket.lastRefill) / 1000
  return Math.min(burst, bucket.tokens + elapsedSeconds * rate)
}

export function createRateLimiter(
  config: RateLimitConfig,
  monotonicNow: Now = () => performance.now(),
): RateLimiter {
  const buckets = new Map<string, Bucket>()
  const ttlMs = config.ttlMs ?? 300_000

  function prune(now: number): void {
    for (const [key, bucket] of buckets) {
      if (
        refilledTokens({ bucket, now, rate: config.rate, burst: config.burst }) >= config.burst &&
        now - bucket.lastRefill >= ttlMs
      ) {
        buckets.delete(key)
      }
    }
  }

  return {
    tryConsume(key: string): boolean {
      const now = monotonicNow()
      let bucket = buckets.get(key)
      if (bucket == null) {
        if (buckets.size >= PRUNE_AT) prune(now)
        bucket = { tokens: config.burst, lastRefill: now }
        buckets.set(key, bucket)
      } else {
        bucket.tokens = refilledTokens({ bucket, now, rate: config.rate, burst: config.burst })
        bucket.lastRefill = now
      }
      if (bucket.tokens < 1) {
        return false
      }
      bucket.tokens -= 1
      return true
    },
    size(): number {
      return buckets.size
    },
  }
}
