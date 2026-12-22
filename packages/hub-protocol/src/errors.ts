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
    super(HubErrors.params('HEAD_MISMATCH', { message, cause: options?.cause }))
  }
}

export class NotSubscribedError extends HubError {
  override name = 'NotSubscribedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('NOT_SUBSCRIBED', { message, cause: options?.cause }))
  }
}

export class RetentionExceededError extends HubError {
  override name = 'RetentionExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('RETENTION_EXCEEDED', { message, cause: options?.cause }))
  }
}

export class InvalidPayloadError extends HubError {
  override name = 'InvalidPayloadError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('INVALID_PAYLOAD', { message, cause: options?.cause }))
  }
}

export class AuthorizationDeniedError extends HubError {
  override name = 'AuthorizationDeniedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('AUTHORIZATION_DENIED', { message, cause: options?.cause }))
  }
}

export class TopicDeniedError extends HubError {
  override name = 'TopicDeniedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_DENIED', { message, cause: options?.cause }))
  }
}

export class KeyPackageQuotaExceededError extends HubError {
  override name = 'KeyPackageQuotaExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('KEYPACKAGE_QUOTA', { message, cause: options?.cause }))
  }
}

export class SubscriptionQuotaExceededError extends HubError {
  override name = 'SubscriptionQuotaExceededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('SUBSCRIPTION_QUOTA', { message, cause: options?.cause }))
  }
}

export class KeyPackageFetchLimitError extends HubError {
  override name = 'KeyPackageFetchLimitError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('KEYPACKAGE_FETCH_LIMIT', { message, cause: options?.cause }))
  }
}

export class WakeNotSupportedError extends HubError {
  override name = 'WakeNotSupportedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('WAKE_NOT_SUPPORTED', { message, cause: options?.cause }))
  }
}

export class RateLimitedError extends HubError {
  override name = 'RateLimitedError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('RATE_LIMITED', { message, cause: options?.cause }))
  }
}

export class ChainExistsError extends HubError {
  override name = 'ChainExistsError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('CHAIN_EXISTS', { message, cause: options?.cause }))
  }
}

export class TopicInUseError extends HubError {
  override name = 'TopicInUseError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_IN_USE', { message, cause: options?.cause }))
  }
}

export class StaleEpochError extends HubError {
  override name = 'StaleEpochError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('STALE_EPOCH', { message, cause: options?.cause }))
  }
}

export class SupersededError extends HubError {
  override name = 'SupersededError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('SUPERSEDED', { message, cause: options?.cause }))
  }
}

export class NodeUnknownError extends HubError {
  override name = 'NodeUnknownError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('NODE_UNKNOWN', { message, cause: options?.cause }))
  }
}

export class ControllerStaleError extends HubError {
  override name = 'ControllerStaleError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('CONTROLLER_STALE', { message, cause: options?.cause }))
  }
}

export class EpochKeyMismatchError extends HubError {
  override name = 'EpochKeyMismatchError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('EPOCH_KEY_MISMATCH', { message, cause: options?.cause }))
  }
}

export class TopicNotBoundError extends HubError {
  override name = 'TopicNotBoundError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('TOPIC_NOT_BOUND', { message, cause: options?.cause }))
  }
}

export class ProofRequiredError extends HubError {
  override name = 'ProofRequiredError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('PROOF_REQUIRED', { message, cause: options?.cause }))
  }
}

export class InvalidStatementError extends HubError {
  override name = 'InvalidStatementError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('INVALID_STATEMENT', { message, cause: options?.cause }))
  }
}

export class StaleViewError extends CodedError {
  override name = 'StaleViewError'

  constructor(message = '', options?: ErrorOptions) {
    super(HubErrors.params('STALE_VIEW', { message, cause: options?.cause }))
  }
}
