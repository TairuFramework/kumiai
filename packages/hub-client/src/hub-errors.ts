import { RequestError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { hubErrorFromCode, RetentionExceededError } from '@kumiai/hub-protocol'

/**
 * Rebuild a named hub error from the wire code its reply carried, so callers
 * branch on the class: a lost compare-and-set is rebased and retried, a retention
 * refusal never is. A transport failure carries no hub code and passes through
 * untouched — that distinction is the point.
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

/**
 * The hub answered — with a result or with a refusal. Either way it is reachable,
 * which is the only thing this predicate is asked about. A transport failure
 * carries no reply and answers `false`.
 */
export function hubAnswered(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled' || result.reason instanceof RequestError
}

/**
 * Permanent means the hub ANSWERED, not that the call failed: a retention above the
 * operator's cap is a settled fact about the request, and no reconnect changes it.
 * Anything else — a dropped socket, a hub mid-restart — is transient, because the
 * cost of retrying a settled refusal is a busy loop while the cost of not retrying a
 * transient one is a peer that never comes back.
 *
 * Mirrors `isPermanentSubscribeFailure` in `@kumiai/rpc`'s hub mux, which is internal
 * to that package. Name as well as instance, for the same reason it gives: a host
 * bundling two copies of hub-protocol would break `instanceof` alone and silently turn
 * a permanent refusal back into a retry loop.
 */
export function isPermanentSubscribeFailure(error: unknown): boolean {
  return (
    error instanceof RetentionExceededError ||
    (error instanceof Error && error.name === 'RetentionExceededError')
  )
}

/**
 * The hub answered "no" on authorization. Keyed on the code, never the message:
 * a misaddressed token and a caller outside the allowlist arrive under the same
 * code with different text, and the text is not part of the wire contract.
 */
export function isAccessDenied(error: unknown): boolean {
  return error instanceof RequestError && error.code === ErrorCodes.ACCESS_DENIED
}
