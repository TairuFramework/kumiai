import { RequestError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { hubErrorFromCode, RetentionExceededError } from '@kumiai/hub-protocol'

/**
 * Rebuild a named hub error from its reply's wire code, so callers branch on the class. A
 * transport failure carries no code and passes through untouched: that distinction is the point.
 */
export function asHubError(error: unknown): unknown {
  if (error instanceof RequestError) {
    return hubErrorFromCode({ code: error.code, message: error.message }) ?? error
  }
  return error
}

export function rethrowHubError(error: unknown): never {
  throw asHubError(error)
}

/** The hub answered, with a result or a refusal: it is reachable. */
export function hubAnswered(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled' || result.reason instanceof RequestError
}

/**
 * A retention above the operator's cap is settled; no reconnect changes it. Everything else is
 * transient: retrying a settled refusal costs a busy loop, not retrying a transient one costs a
 * peer that never comes back. Mirrors `@kumiai/rpc`'s internal check. Matches the name too, since
 * two bundled copies of hub-protocol break `instanceof` and turn the refusal into a retry loop.
 */
export function isPermanentSubscribeFailure(error: unknown): boolean {
  return (
    error instanceof RetentionExceededError ||
    (error instanceof Error && error.name === 'RetentionExceededError')
  )
}

/** Keyed on the code, never the message: the text is not part of the wire contract. */
export function isAccessDenied(error: unknown): boolean {
  return error instanceof RequestError && error.code === ErrorCodes.ACCESS_DENIED
}
