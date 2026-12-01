import { RateLimitedError } from '@kumiai/hub-protocol'
import { getBackoffDelay, type RetryBackoff, sleep } from '@sozai/async'

import { asHubError } from './hub-errors.js'
import type { RequestPacer } from './request-pacer.js'

// 0.5 s, 1 s, 2 s: inside a sync session's idle timeout, long enough for the hub bucket to refill.
const RATE_LIMITED_RETRIES = 3
const RATE_LIMITED_BACKOFF: RetryBackoff = { initialMs: 500 }

// Every request shares the pacer, so a fetch cannot overtake an earlier subscribe; only what the
// hub counts costs a token. A rate-limited refusal took no effect, so it is resent later.
export async function pacedRequest<T>(
  pacer: RequestPacer,
  signal: AbortSignal,
  request: () => Promise<T>,
  tokens = 1,
): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    await pacer.acquire(tokens, signal)
    try {
      return await request()
    } catch (error) {
      if (attempt >= RATE_LIMITED_RETRIES || !(asHubError(error) instanceof RateLimitedError))
        throw error
      const wait = getBackoffDelay(RATE_LIMITED_BACKOFF, attempt + 1)
      const waited = await sleep(wait, signal).then(
        () => true,
        () => false,
      )
      if (!waited) throw error
    }
  }
}
