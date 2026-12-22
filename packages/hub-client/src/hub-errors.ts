import { RequestError, ServerAuthenticationError } from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { EnkakuErrors } from '@enkaku/protocol'
import { HubErrors } from '@kumiai/hub-protocol'

export function isHubReply(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    !EnkakuErrors.isDirect(error, 'CONNECTION_FAILED', 'CONNECTION_LOST', 'CLIENT_CLOSED') &&
    !isHTTPFailure(error)
  )
}

export function isHTTPFailure(error: unknown): boolean {
  return (
    error instanceof RequestError &&
    HTTPTransportErrors.isDirect(
      error,
      'HTTP_INVALID',
      'HTTP_UNAUTHENTICATED',
      'HTTP_DENIED',
      'HTTP_NOT_FOUND',
      'HTTP_LIMITED',
      'HTTP_OUTCOME_UNKNOWN',
    )
  )
}

export function hubAnswered(result: PromiseSettledResult<unknown>): boolean {
  return result.status === 'fulfilled' || isHubReply(result.reason)
}

export function isPermanentSubscribeFailure(error: unknown): boolean {
  return HubErrors.isDirect(error, 'RETENTION_EXCEEDED', 'TOPIC_DENIED')
}

export function isAccessDenied(error: unknown): boolean {
  return (
    EnkakuErrors.isDirect(error, 'ACCESS_DENIED', 'TOKEN_EXPIRED') ||
    HubErrors.isDirect(error, 'AUTHORIZATION_DENIED') ||
    (error instanceof ServerAuthenticationError &&
      EnkakuErrors.isDirect(error, 'REPLY_IDENTITY_MISMATCH'))
  )
}
