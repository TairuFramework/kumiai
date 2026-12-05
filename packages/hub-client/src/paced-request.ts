import { RateLimitedError } from '@kumiai/hub-protocol'
import { getBackoffDelay, type RetryBackoff, sleep } from '@sozai/async'

import { asHubError } from './hub-errors.js'
import type { RequestPacer } from './request-pacer.js'

const RATE_LIMITED_RETRIES = 3
const RATE_LIMITED_BACKOFF: RetryBackoff = { initialMs: 500 }

export type PacedRequestParams<T> = {
  pacer: RequestPacer
  signal: AbortSignal
  request: () => Promise<T>
  tokens?: number
}

export async function pacedRequest<T>({
  pacer,
  signal,
  request,
  tokens = 1,
}: PacedRequestParams<T>): Promise<T> {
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
