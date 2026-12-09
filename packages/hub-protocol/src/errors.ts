export const HUB_ERROR_CODES = {
  headMismatch: 'HUB_HEAD_MISMATCH',
  notSubscribed: 'HUB_NOT_SUBSCRIBED',
  retentionExceeded: 'HUB_RETENTION_EXCEEDED',
  invalidPayload: 'HUB_INVALID_PAYLOAD',
  authorizationDenied: 'HUB_AUTHORIZATION_DENIED',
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
  proofRequired: 'HUB_PROOF_REQUIRED',
  invalidStatement: 'HUB_INVALID_STATEMENT',
} as const

export type HubErrorCode = (typeof HUB_ERROR_CODES)[keyof typeof HUB_ERROR_CODES]

export class HeadMismatchError extends Error {
  override name = 'HeadMismatchError'
}

export class NotSubscribedError extends Error {
  override name = 'NotSubscribedError'
}

export class RetentionExceededError extends Error {
  override name = 'RetentionExceededError'
}

export class InvalidPayloadError extends Error {
  override name = 'InvalidPayloadError'
}

export class AuthorizationDeniedError extends Error {
  override name = 'AuthorizationDeniedError'
}

export class KeyPackageQuotaExceededError extends Error {
  override name = 'KeyPackageQuotaExceededError'
}

export class SubscriptionQuotaExceededError extends Error {
  override name = 'SubscriptionQuotaExceededError'
}

export class KeyPackageFetchLimitError extends Error {
  override name = 'KeyPackageFetchLimitError'
}

export class WakeNotSupportedError extends Error {
  override name = 'WakeNotSupportedError'
}

export class RateLimitedError extends Error {
  override name = 'RateLimitedError'
}

export class ChainExistsError extends Error {
  override name = 'ChainExistsError'
}

export class TopicInUseError extends Error {
  override name = 'TopicInUseError'
}

export class StaleEpochError extends Error {
  override name = 'StaleEpochError'
}

export class SupersededError extends Error {
  override name = 'SupersededError'
}

export class NodeUnknownError extends Error {
  override name = 'NodeUnknownError'
}

export class ControllerStaleError extends Error {
  override name = 'ControllerStaleError'
}

export class EpochKeyMismatchError extends Error {
  override name = 'EpochKeyMismatchError'
}

export class ProofRequiredError extends Error {
  override name = 'ProofRequiredError'
}

export class InvalidStatementError extends Error {
  override name = 'InvalidStatementError'
}

export function hubErrorCodeOf(error: unknown): HubErrorCode | null {
  if (error instanceof HeadMismatchError) return HUB_ERROR_CODES.headMismatch
  if (error instanceof NotSubscribedError) return HUB_ERROR_CODES.notSubscribed
  if (error instanceof RetentionExceededError) return HUB_ERROR_CODES.retentionExceeded
  if (error instanceof InvalidPayloadError) return HUB_ERROR_CODES.invalidPayload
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
  if (error instanceof ProofRequiredError) return HUB_ERROR_CODES.proofRequired
  if (error instanceof InvalidStatementError) return HUB_ERROR_CODES.invalidStatement
  return null
}

export type HubErrorFromCodeParams = {
  code: string
  message: string
}

export function hubErrorFromCode({ code, message }: HubErrorFromCodeParams): Error | null {
  switch (code) {
    case HUB_ERROR_CODES.headMismatch:
      return new HeadMismatchError(message)
    case HUB_ERROR_CODES.notSubscribed:
      return new NotSubscribedError(message)
    case HUB_ERROR_CODES.retentionExceeded:
      return new RetentionExceededError(message)
    case HUB_ERROR_CODES.invalidPayload:
      return new InvalidPayloadError(message)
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
