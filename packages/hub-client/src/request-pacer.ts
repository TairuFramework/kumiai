import { HUB_ERROR_CODES, RateLimitedError } from '@kumiai/hub-protocol'
import { createTokenBucket, type TokenBucket } from '@sozai/async'
import type { Now } from '@sozai/runtime'

/**
 * Hub requests a device sends per second, and at once: 90% of the rate and 80% of the burst of
 * hub-server's `DEFAULT_RATE_LIMITS.perDID`, leaving room for clock skew. Inlined so the client
 * does not depend on the server; a test pins them below it.
 */
export const HUB_REQUEST_PACE: { rate: number; burst: number } = {
  rate: 18,
  burst: 40,
}

export type RequestPacerParams = {
  /** Requests per second. */
  rate: number
  /** Requests sent at once before the rate applies. */
  burst: number
  monotonicNow: Now
  sleep?: (ms: number) => Promise<void>
}

/**
 * `acquire(tokens?, signal?)` resolves once a request costing `tokens` (default 1) may be sent;
 * callers are served in order, so a request costing nothing still waits for every earlier one.
 * An aborted acquire rejects with `signal.reason` and takes no token.
 */
export type RequestPacer = TokenBucket

/** A token bucket: `burst` requests at once, then `rate` per second. */
export function createRequestPacer(params: RequestPacerParams): RequestPacer {
  return createTokenBucket({
    rate: params.rate,
    burst: params.burst,
    now: params.monotonicNow,
    sleep: params.sleep,
  })
}

/** What hubs answered a spent rate limit with before `HUB_RATE_LIMITED`, among other refusals. */
const LEGACY_REFUSAL = 'EK01'

/**
 * The code of a hub refusal for a spent rate limit, found anywhere in the cause chain, or null.
 * `EK01` counts too, from hubs that answered every handler refusal with it.
 */
export function rateLimitCode(error: unknown): string | null {
  for (let cause = error; cause instanceof Error; cause = cause.cause) {
    if (cause instanceof RateLimitedError || cause.name === 'RateLimitedError')
      return HUB_ERROR_CODES.rateLimited
    const code = (cause as { code?: unknown }).code
    if (code === HUB_ERROR_CODES.rateLimited || code === LEGACY_REFUSAL) return code
  }
  return null
}
