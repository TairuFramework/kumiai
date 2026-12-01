import { RateLimitedError } from '@kumiai/hub-protocol'
import { sleep } from '@sozai/async'

import { asHubError } from './hub-errors.js'
import type { RequestPacer } from './request-pacer.js'

// Retries of a request the hub refused as rate-limited, waiting 0.5 s, 1 s, then 2 s: well inside a
// sync session's idle timeout, and long enough for the hub's per-DID bucket to refill.
const RATE_LIMITED_RETRIES = 3
const RATE_LIMITED_RETRY_MS = 500

// Requests share the pacer, so the hub receives them in call order: a fetch issued after a
// subscribe must not overtake it. Only what the hub counts against the DID costs a token.
// A rate-limited refusal took no effect, so it is sent again once the hub's bucket has had time
// to refill. It goes behind the requests queued meanwhile.
export async function pacedRequest<T>(
  pacer: RequestPacer,
  signal: AbortSignal,
  request: () => Promise<T>,
  tokens = 1,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await pacer.acquire(tokens)
    try {
      return await request()
    } catch (error) {
      if (attempt >= RATE_LIMITED_RETRIES || !(asHubError(error) instanceof RateLimitedError))
        throw error
      const waited = await sleep(RATE_LIMITED_RETRY_MS * 2 ** attempt, signal).then(
        () => true,
        () => false,
      )
      if (!waited) throw error
    }
  }
}
