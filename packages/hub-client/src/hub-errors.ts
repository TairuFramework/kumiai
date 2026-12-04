import { RequestError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { hubErrorFromCode, RetentionExceededError } from '@kumiai/hub-protocol'

export function asHubError(error: unknown): unknown {
  if (error instanceof RequestError) {
    return hubErrorFromCode({ code: error.code, message: error.message }) ?? error
  }
  return error
}

export function rethrowHubError(error: unknown): never {
  throw asHubError(error)
}

export function hubAnswered(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled' || result.reason instanceof RequestError
}

export function isPermanentSubscribeFailure(error: unknown): boolean {
  return (
    error instanceof RetentionExceededError ||
    (error instanceof Error && error.name === 'RetentionExceededError')
  )
}

export function isAccessDenied(error: unknown): boolean {
  return error instanceof RequestError && error.code === ErrorCodes.ACCESS_DENIED
}
