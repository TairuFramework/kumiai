import { HubErrors } from '@kumiai/hub-protocol'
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

export function isRateLimited(error: unknown): boolean {
  return HubErrors.is(error, 'RATE_LIMITED')
}
