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
    default:
      return null
  }
}
