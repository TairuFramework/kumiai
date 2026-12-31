import { ClientErrors, RequestError } from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { EnkakuErrors } from '@enkaku/protocol'
import { getHubErrorReason, HubErrors } from '@kumiai/hub-protocol'
import { getErrorDetails } from '@sozai/error'

export function isHubReply(error: unknown): boolean {
  if (getHubErrorReason(error) != null) return true
  if (getErrorDetails(error)?.namespace !== 'EK') return error instanceof RequestError
  return (
    !EnkakuErrors.isDirect(error, 'CONNECTION_FAILED', 'CONNECTION_LOST', 'CLIENT_CLOSED') &&
    !isRequestTimeout(error) &&
    !isReplyAuthenticationFailure(error) &&
    !isHTTPFailure(error)
  )
}

export function isRequestTimeout(error: unknown): boolean {
  return EnkakuErrors.isDirect(error, 'REQUEST_TIMEOUT')
}

export function isReplyAuthenticationFailure(error: unknown): boolean {
  return (
    ClientErrors.isDirect(error, 'INVALID_SERVER_ID') ||
    (!(error instanceof RequestError) &&
      EnkakuErrors.isDirect(
        error,
        'REPLY_UNSIGNED',
        'REPLY_INVALID_SIGNATURE',
        'REPLY_IDENTITY_MISMATCH',
        'REPLY_UNBOUND',
      ))
  )
}

export function isReplyIdentityMismatch(error: unknown): boolean {
  return (
    isReplyAuthenticationFailure(error) && EnkakuErrors.isDirect(error, 'REPLY_IDENTITY_MISMATCH')
  )
}

export function isHTTPFailure(error: unknown): boolean {
  return HTTPTransportErrors.isDirect(
    error,
    'HTTP_INVALID',
    'HTTP_UNAUTHENTICATED',
    'HTTP_DENIED',
    'HTTP_NOT_FOUND',
    'HTTP_LIMITED',
    'HTTP_OUTCOME_UNKNOWN',
    'HTTP_RESPONSE_TOO_LARGE',
    'HTTP_RESPONSE_UNREADABLE',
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
    isReplyIdentityMismatch(error)
  )
}
