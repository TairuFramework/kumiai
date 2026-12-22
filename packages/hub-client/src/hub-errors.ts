import { RequestError, ServerAuthenticationError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import {
  AuthorizationDeniedError,
  HUB_ERROR_CODES,
  hubErrorFromCode,
  RetentionExceededError,
  TopicDeniedError,
} from '@kumiai/hub-protocol'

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
    error instanceof TopicDeniedError ||
    (error instanceof Error &&
      (error.name === 'RetentionExceededError' || error.name === 'TopicDeniedError'))
  )
}

export function isAccessDenied(error: unknown): boolean {
  if (error instanceof ServerAuthenticationError)
    return error.code === ErrorCodes.REPLY_IDENTITY_MISMATCH
  if (error instanceof AuthorizationDeniedError) return true
  if (typeof error !== 'object' || error == null || !('code' in error)) return false
  return (
    error.code === ErrorCodes.ACCESS_DENIED ||
    error.code === HUB_ERROR_CODES.authorizationDenied ||
    error.code === 'FORBIDDEN' ||
    error.code === 'UNAUTHORIZED'
  )
}
