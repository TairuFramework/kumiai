import { HubClientErrors, isHubReply, isReplyAuthenticationFailure } from '@kumiai/hub-client'
import { PeerErrors } from '@kumiai/rpc'
import { getErrorDetails, hasCategory } from '@sozai/error'

import { DeviceErrors } from './error-registry.js'

function isTerminal(error: unknown): boolean {
  return (
    DeviceErrors.is(
      error,
      'SETTLEMENT_WRITE_INTERRUPTED',
      'GROUP_REJOINING',
      'GROUP_REJOIN_INTERRUPTED',
      'HUB_CHANGING',
      'HUB_CHANGE_INTERRUPTED',
      'HUB_RECEIVE_ENDED',
    ) || PeerErrors.is(error, 'RECOVERY_INTERRUPTED')
  )
}

function hasUnauthenticatedReply(error: unknown): boolean {
  return (
    isReplyAuthenticationFailure(error) ||
    (error instanceof Error && error.cause != null && hasUnauthenticatedReply(error.cause))
  )
}

export function isRetryableSettlementError(error: unknown): boolean {
  if (isTerminal(error) || hasUnauthenticatedReply(error)) return false
  return (
    hasCategory(error, 'unavailable', 'outcomeUnknown') ||
    isHubReply(error) ||
    getErrorDetails(error)?.namespace === 'EK' ||
    HubClientErrors.isDirect(error, 'HUB_CONNECTION_REPLACED') ||
    PeerErrors.isDirect(error, 'RECOVERY_REQUIRED', 'HUB_ACTIVATION_INTERRUPTED') ||
    DeviceErrors.isDirect(error, 'SETTLEMENT_HOOK_FAILED', 'HUB_IDENTITY_MISMATCH') ||
    (error instanceof Error && error.name === 'TypeError')
  )
}
