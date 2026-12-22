export const HUB_ERROR_CODES = {
  headMismatch: 'HUB_HEAD_MISMATCH',
  notSubscribed: 'HUB_NOT_SUBSCRIBED',
  retentionExceeded: 'HUB_RETENTION_EXCEEDED',
  invalidPayload: 'HUB_INVALID_PAYLOAD',
  authorizationDenied: 'HUB_AUTHORIZATION_DENIED',
  topicDenied: 'HUB_TOPIC_DENIED',
  keyPackageQuota: 'HUB_KEYPACKAGE_QUOTA',
  subscriptionQuota: 'HUB_SUBSCRIPTION_QUOTA',
  keyPackageFetchLimit: 'HUB_KEYPACKAGE_FETCH_LIMIT',
  wakeNotSupported: 'HUB_WAKE_NOT_SUPPORTED',
  rateLimited: 'HUB_RATE_LIMITED',
  chainExists: 'HUB_CHAIN_EXISTS',
  topicInUse: 'HUB_TOPIC_IN_USE',
  staleEpoch: 'HUB_STALE_EPOCH',
  superseded: 'HUB_SUPERSEDED',
  nodeUnknown: 'HUB_NODE_UNKNOWN',
  controllerStale: 'HUB_CONTROLLER_STALE',
  epochKeyMismatch: 'HUB_EPOCH_KEY_MISMATCH',
  topicNotBound: 'HUB_TOPIC_NOT_BOUND',
  proofRequired: 'HUB_PROOF_REQUIRED',
  invalidStatement: 'HUB_INVALID_STATEMENT',
} as const

export type HubErrorCode = (typeof HUB_ERROR_CODES)[keyof typeof HUB_ERROR_CODES]

export type HubRetryKind = 'same' | 'refresh' | 'rebuild' | 'conditional'

export function hubRetryKind(code: HubErrorCode): HubRetryKind | null {
  switch (code) {
    case HUB_ERROR_CODES.rateLimited:
      return 'same'
    case HUB_ERROR_CODES.staleEpoch:
    case HUB_ERROR_CODES.controllerStale:
      return 'refresh'
    case HUB_ERROR_CODES.headMismatch:
      return 'rebuild'
    case HUB_ERROR_CODES.nodeUnknown:
    case HUB_ERROR_CODES.topicNotBound:
      return 'conditional'
    default:
      return null
  }
}

export abstract class HubError extends Error {
  abstract get code(): HubErrorCode
}

export class HeadMismatchError extends HubError {
  override name = 'HeadMismatchError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.headMismatch
  }
}

export class NotSubscribedError extends HubError {
  override name = 'NotSubscribedError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.notSubscribed
  }
}

export class RetentionExceededError extends HubError {
  override name = 'RetentionExceededError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.retentionExceeded
  }
}

export class InvalidPayloadError extends HubError {
  override name = 'InvalidPayloadError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.invalidPayload
  }
}

export class AuthorizationDeniedError extends HubError {
  override name = 'AuthorizationDeniedError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.authorizationDenied
  }
}

export class TopicDeniedError extends HubError {
  override name = 'TopicDeniedError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.topicDenied
  }
}

export class KeyPackageQuotaExceededError extends HubError {
  override name = 'KeyPackageQuotaExceededError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.keyPackageQuota
  }
}

export class SubscriptionQuotaExceededError extends HubError {
  override name = 'SubscriptionQuotaExceededError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.subscriptionQuota
  }
}

export class KeyPackageFetchLimitError extends HubError {
  override name = 'KeyPackageFetchLimitError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.keyPackageFetchLimit
  }
}

export class WakeNotSupportedError extends HubError {
  override name = 'WakeNotSupportedError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.wakeNotSupported
  }
}

export class RateLimitedError extends HubError {
  override name = 'RateLimitedError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.rateLimited
  }
}

export class ChainExistsError extends HubError {
  override name = 'ChainExistsError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.chainExists
  }
}

export class TopicInUseError extends HubError {
  override name = 'TopicInUseError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.topicInUse
  }
}

export class StaleEpochError extends HubError {
  override name = 'StaleEpochError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.staleEpoch
  }
}

export class SupersededError extends HubError {
  override name = 'SupersededError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.superseded
  }
}

export class NodeUnknownError extends HubError {
  override name = 'NodeUnknownError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.nodeUnknown
  }
}

export class ControllerStaleError extends HubError {
  override name = 'ControllerStaleError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.controllerStale
  }
}

export class EpochKeyMismatchError extends HubError {
  override name = 'EpochKeyMismatchError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.epochKeyMismatch
  }
}

export class TopicNotBoundError extends HubError {
  override name = 'TopicNotBoundError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.topicNotBound
  }
}

export class ProofRequiredError extends HubError {
  override name = 'ProofRequiredError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.proofRequired
  }
}

export class InvalidStatementError extends HubError {
  override name = 'InvalidStatementError'

  override get code(): HubErrorCode {
    return HUB_ERROR_CODES.invalidStatement
  }
}

export function hubErrorCodeOf(error: unknown): HubErrorCode | null {
  if (error instanceof HeadMismatchError) return HUB_ERROR_CODES.headMismatch
  if (error instanceof NotSubscribedError) return HUB_ERROR_CODES.notSubscribed
  if (error instanceof RetentionExceededError) return HUB_ERROR_CODES.retentionExceeded
  if (error instanceof InvalidPayloadError) return HUB_ERROR_CODES.invalidPayload
  if (error instanceof TopicDeniedError) return HUB_ERROR_CODES.topicDenied
  if (error instanceof AuthorizationDeniedError) return HUB_ERROR_CODES.authorizationDenied
  if (error instanceof KeyPackageQuotaExceededError) return HUB_ERROR_CODES.keyPackageQuota
  if (error instanceof SubscriptionQuotaExceededError) return HUB_ERROR_CODES.subscriptionQuota
  if (error instanceof KeyPackageFetchLimitError) return HUB_ERROR_CODES.keyPackageFetchLimit
  if (error instanceof WakeNotSupportedError) return HUB_ERROR_CODES.wakeNotSupported
  if (error instanceof RateLimitedError) return HUB_ERROR_CODES.rateLimited
  if (error instanceof ChainExistsError) return HUB_ERROR_CODES.chainExists
  if (error instanceof TopicInUseError) return HUB_ERROR_CODES.topicInUse
  if (error instanceof StaleEpochError) return HUB_ERROR_CODES.staleEpoch
  if (error instanceof SupersededError) return HUB_ERROR_CODES.superseded
  if (error instanceof NodeUnknownError) return HUB_ERROR_CODES.nodeUnknown
  if (error instanceof ControllerStaleError) return HUB_ERROR_CODES.controllerStale
  if (error instanceof EpochKeyMismatchError) return HUB_ERROR_CODES.epochKeyMismatch
  if (error instanceof TopicNotBoundError) return HUB_ERROR_CODES.topicNotBound
  if (error instanceof ProofRequiredError) return HUB_ERROR_CODES.proofRequired
  if (error instanceof InvalidStatementError) return HUB_ERROR_CODES.invalidStatement
  return null
}

export type HubErrorFromCodeParams = {
  code: string
  message: string
}

export function hubErrorFromCode({ code, message }: HubErrorFromCodeParams): HubError | null {
  switch (code) {
    case HUB_ERROR_CODES.headMismatch:
      return new HeadMismatchError(message)
    case HUB_ERROR_CODES.notSubscribed:
      return new NotSubscribedError(message)
    case HUB_ERROR_CODES.retentionExceeded:
      return new RetentionExceededError(message)
    case HUB_ERROR_CODES.invalidPayload:
      return new InvalidPayloadError(message)
    case HUB_ERROR_CODES.topicDenied:
      return new TopicDeniedError(message)
    case HUB_ERROR_CODES.authorizationDenied:
      return new AuthorizationDeniedError(message)
    case HUB_ERROR_CODES.keyPackageQuota:
      return new KeyPackageQuotaExceededError(message)
    case HUB_ERROR_CODES.subscriptionQuota:
      return new SubscriptionQuotaExceededError(message)
    case HUB_ERROR_CODES.keyPackageFetchLimit:
      return new KeyPackageFetchLimitError(message)
    case HUB_ERROR_CODES.wakeNotSupported:
      return new WakeNotSupportedError(message)
    case HUB_ERROR_CODES.rateLimited:
      return new RateLimitedError(message)
    case HUB_ERROR_CODES.chainExists:
      return new ChainExistsError(message)
    case HUB_ERROR_CODES.topicInUse:
      return new TopicInUseError(message)
    case HUB_ERROR_CODES.staleEpoch:
      return new StaleEpochError(message)
    case HUB_ERROR_CODES.superseded:
      return new SupersededError(message)
    case HUB_ERROR_CODES.nodeUnknown:
      return new NodeUnknownError(message)
    case HUB_ERROR_CODES.controllerStale:
      return new ControllerStaleError(message)
    case HUB_ERROR_CODES.epochKeyMismatch:
      return new EpochKeyMismatchError(message)
    case HUB_ERROR_CODES.topicNotBound:
      return new TopicNotBoundError(message)
    case HUB_ERROR_CODES.proofRequired:
      return new ProofRequiredError(message)
    case HUB_ERROR_CODES.invalidStatement:
      return new InvalidStatementError(message)
    default:
      return null
  }
}

export class StaleViewError extends Error {
  override name = 'StaleViewError'
}
