import { CodedError, getErrorDetails } from '@sozai/error'

import { type HubErrorReason, HubErrors } from './error-registry.js'

function isHubErrorReason(reason: string): reason is HubErrorReason {
  return reason !== 'STALE_VIEW' && Object.hasOwn(HubErrors.definitions, reason)
}

export function getHubErrorReason(error: unknown): HubErrorReason | null {
  const reason = getErrorDetails(error)?.reason
  return reason !== undefined && isHubErrorReason(reason) && HubErrors.isDirect(error, reason)
    ? reason
    : null
}

export type HubRetryKind = 'same' | 'refresh' | 'rebuild' | 'conditional'

export function hubRetryKind(reason: HubErrorReason): HubRetryKind | null {
  switch (reason) {
    case 'RATE_LIMITED':
      return 'same'
    case 'STALE_EPOCH':
    case 'CONTROLLER_STALE':
      return 'refresh'
    case 'HEAD_MISMATCH':
      return 'rebuild'
    case 'NODE_UNKNOWN':
    case 'TOPIC_NOT_BOUND':
      return 'conditional'
    default:
      return null
  }
}

export abstract class HubError extends CodedError {}

export class HeadMismatchError extends HubError {
  override name = 'HeadMismatchError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('HEAD_MISMATCH', { ...options, message }))
  }
}

export class NotSubscribedError extends HubError {
  override name = 'NotSubscribedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('NOT_SUBSCRIBED', { ...options, message }))
  }
}

export class RetentionExceededError extends HubError {
  override name = 'RetentionExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('RETENTION_EXCEEDED', { ...options, message }))
  }
}

export class InvalidPayloadError extends HubError {
  override name = 'InvalidPayloadError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('INVALID_PAYLOAD', { ...options, message }))
  }
}

export class AuthorizationDeniedError extends HubError {
  override name = 'AuthorizationDeniedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('AUTHORIZATION_DENIED', { ...options, message }))
  }
}

export class TopicDeniedError extends HubError {
  override name = 'TopicDeniedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_DENIED', { ...options, message }))
  }
}

export class KeyPackageQuotaExceededError extends HubError {
  override name = 'KeyPackageQuotaExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('KEYPACKAGE_QUOTA', { ...options, message }))
  }
}

export class SubscriptionQuotaExceededError extends HubError {
  override name = 'SubscriptionQuotaExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('SUBSCRIPTION_QUOTA', { ...options, message }))
  }
}

export class KeyPackageFetchLimitError extends HubError {
  override name = 'KeyPackageFetchLimitError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('KEYPACKAGE_FETCH_LIMIT', { ...options, message }))
  }
}

export class WakeNotSupportedError extends HubError {
  override name = 'WakeNotSupportedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('WAKE_NOT_SUPPORTED', { ...options, message }))
  }
}

export class RateLimitedError extends HubError {
  override name = 'RateLimitedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('RATE_LIMITED', { ...options, message }))
  }
}

export class ChainExistsError extends HubError {
  override name = 'ChainExistsError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('CHAIN_EXISTS', { ...options, message }))
  }
}

export class TopicInUseError extends HubError {
  override name = 'TopicInUseError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_IN_USE', { ...options, message }))
  }
}

export class StaleEpochError extends HubError {
  override name = 'StaleEpochError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('STALE_EPOCH', { ...options, message }))
  }
}

export class SupersededError extends HubError {
  override name = 'SupersededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('SUPERSEDED', { ...options, message }))
  }
}

export class NodeUnknownError extends HubError {
  override name = 'NodeUnknownError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('NODE_UNKNOWN', { ...options, message }))
  }
}

export class ControllerStaleError extends HubError {
  override name = 'ControllerStaleError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('CONTROLLER_STALE', { ...options, message }))
  }
}

export class EpochKeyMismatchError extends HubError {
  override name = 'EpochKeyMismatchError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('EPOCH_KEY_MISMATCH', { ...options, message }))
  }
}

export class TopicNotBoundError extends HubError {
  override name = 'TopicNotBoundError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_NOT_BOUND', { ...options, message }))
  }
}

export class ProofRequiredError extends HubError {
  override name = 'ProofRequiredError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('PROOF_REQUIRED', { ...options, message }))
  }
}

export class InvalidStatementError extends HubError {
  override name = 'InvalidStatementError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('INVALID_STATEMENT', { ...options, message }))
  }
}

export class StaleViewError extends CodedError {
  override name = 'StaleViewError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('STALE_VIEW', { ...options, message }))
  }
}
