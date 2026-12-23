import { RequestError } from '@enkaku/client'
import { HubClientErrors } from '@kumiai/hub-client'
import { HubError } from '@kumiai/hub-protocol'
import { PeerErrors } from '@kumiai/rpc'

import { DeviceErrors } from './error-registry.js'

function isConnectionReplaced(error: unknown): boolean {
  return HubClientErrors.isDirect(error, 'HUB_CONNECTION_REPLACED', 'HUB_REQUEST_INTERRUPTED')
}

export function isRetryableSettlementError(error: unknown): boolean {
  return (
    error instanceof HubError ||
    error instanceof RequestError ||
    isConnectionReplaced(error) ||
    PeerErrors.isDirect(
      error,
      'RECOVERY_REQUIRED',
      'HUB_ACTIVATION_INTERRUPTED',
      'COMMIT_OUTCOME_UNKNOWN',
    ) ||
    DeviceErrors.isDirect(
      error,
      'SETTLEMENT_HOOK_FAILED',
      'SETTLEMENT_PENDING',
      'HUB_UNAVAILABLE',
      'HUB_IDENTITY_MISMATCH',
      'HUB_DID_UNAVAILABLE',
    ) ||
    (error instanceof Error &&
      (error.name === 'TypeError' ||
        (PeerErrors.isDirect(error, 'HUB_ACTIVATION_FAILED') && isConnectionReplaced(error.cause))))
  )
}
