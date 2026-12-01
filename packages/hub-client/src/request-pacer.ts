import { HUB_ERROR_CODES, RateLimitedError } from '@kumiai/hub-protocol'
import { sleep } from '@sozai/async'
import type { Now } from '@sozai/runtime'

/**
 * Hub requests a device sends per second, and at once. The hub counts publishes, subscribes and
 * unsubscribes against one per-DID bucket and refuses the excess; this stays under it with room
 * for its clock and ours to disagree.
 *
 * 90% of the rate and 80% of the burst of hub-server's `DEFAULT_RATE_LIMITS.perDID`, inlined so
 * the client does not depend on the server; a test pins them below it.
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

export type RequestPacer = {
  /**
   * Resolves once a request costing `tokens` (default 1) may be sent; callers are served in order,
   * so a request costing nothing still waits for every earlier one.
   */
  acquire(tokens?: number): Promise<void>
}

/** A token bucket: `burst` requests at once, then `rate` per second. */
export function createRequestPacer(params: RequestPacerParams): RequestPacer {
  const { rate, burst } = params
  const monotonicNow = params.monotonicNow
  const wait = params.sleep ?? sleep
  let tokens = burst
  let refilledAt = monotonicNow()
  let queue: Promise<void> = Promise.resolve()

  function refill(): void {
    const at = monotonicNow()
    tokens = Math.min(burst, tokens + ((at - refilledAt) * rate) / 1_000)
    refilledAt = at
  }

  return {
    acquire(cost = 1): Promise<void> {
      const turn = queue.then(async () => {
        refill()
        while (tokens < cost) {
          await wait(Math.ceil(((cost - tokens) * 1_000) / rate))
          refill()
        }
        tokens -= cost
      })
      queue = turn.catch(() => {})
      return turn
    },
  }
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
