import { HUB_ERROR_CODES, RateLimitedError } from '@kumiai/hub-protocol'
import { createTokenBucket, type TokenBucket } from '@sozai/async'
import type { Now } from '@sozai/runtime'

export const HUB_REQUEST_PACE: { rate: number; burst: number } = {
  rate: 18,
  burst: 40,
}

export type RequestPacerParams = {
  rate: number
  burst: number
  monotonicNow: Now
  sleep?: (ms: number) => Promise<void>
}

export type RequestPacer = TokenBucket

export function createRequestPacer(params: RequestPacerParams): RequestPacer {
  return createTokenBucket({
    rate: params.rate,
    burst: params.burst,
    now: params.monotonicNow,
    sleep: params.sleep,
  })
}

const LEGACY_REFUSAL = 'EK01'

export function rateLimitCode(error: unknown): string | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof RateLimitedError || cause.name === 'RateLimitedError')
      return HUB_ERROR_CODES.rateLimited
    const code = (cause as { code?: unknown }).code
    if (code === HUB_ERROR_CODES.rateLimited || code === LEGACY_REFUSAL) return code
  }
  return null
}
