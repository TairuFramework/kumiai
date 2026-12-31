import { ClientErrors } from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { EnkakuErrors } from '@enkaku/protocol'
import { getHubErrorReason } from '@kumiai/hub-protocol'
import { getErrorDetails } from '@sozai/error'

export function isPlainError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'Error' || error.name === 'CodedError')
}

export function isInvalidHubReply(error: unknown): boolean {
  const details = getErrorDetails(error)
  return details?.namespace === 'KM' && details.reason === 'HUB_REPLY_INVALID'
}

export function isReplyAuthenticationFailure(error: unknown): boolean {
  return (
    ClientErrors.isDirect(error, 'INVALID_SERVER_ID') ||
    EnkakuErrors.isDirect(
      error,
      'REPLY_UNSIGNED',
      'REPLY_INVALID_SIGNATURE',
      'REPLY_IDENTITY_MISMATCH',
      'REPLY_UNBOUND',
    )
  )
}

function isHTTPFailure(error: unknown): boolean {
  return HTTPTransportErrors.isDirect(
    error,
    'HTTP_INVALID',
    'HTTP_UNAUTHENTICATED',
    'HTTP_DENIED',
    'HTTP_NOT_FOUND',
    'HTTP_LIMITED',
    'HTTP_OUTCOME_UNKNOWN',
  )
}

export function isUnansweredLookup(error: unknown): boolean {
  const reason = getHubErrorReason(error)
  if (reason !== null) return reason === 'RATE_LIMITED'
  if (
    isReplyAuthenticationFailure(error) ||
    EnkakuErrors.isDirect(error, 'REPLAY_DETECTED', 'INVALID_ERROR_REPLY')
  )
    return false
  if (isHTTPFailure(error) || isInvalidHubReply(error)) return true
  const details = getErrorDetails(error)
  if (details?.namespace === 'EK')
    return EnkakuErrors.hasCategory(
      error,
      'internal',
      'limited',
      'unavailable',
      'outcomeUnknown',
      'cancelled',
      'unsupported',
    )
  if (details?.namespace === 'KK') return details.category === 'unavailable'
  if (error instanceof Error && 'code' in error && !details) return false
  return isPlainError(error)
}
