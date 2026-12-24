import {
  AuthorizationDeniedError,
  InvalidStatementError,
  KeyPackageFetchLimitError,
  KeyPackageQuotaExceededError,
  NotSubscribedError,
  RateLimitedError,
  TopicDeniedError,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import { isPublicError } from '@sozai/error'
import { expect } from 'vitest'

const classes = {
  AUTHORIZATION_DENIED: AuthorizationDeniedError,
  INVALID_STATEMENT: InvalidStatementError,
  KEYPACKAGE_FETCH_LIMIT: KeyPackageFetchLimitError,
  KEYPACKAGE_QUOTA: KeyPackageQuotaExceededError,
  NOT_SUBSCRIBED: NotSubscribedError,
  RATE_LIMITED: RateLimitedError,
  TOPIC_DENIED: TopicDeniedError,
  TOPIC_NOT_BOUND: TopicNotBoundError,
}

type ExpectedHubError = {
  code: string
  reason: keyof typeof classes
  message?: string
}

export function publicHubError(expected: ExpectedHubError) {
  return (error: unknown) => {
    expect(error).toBeInstanceOf(classes[expected.reason])
    expect(error).toMatchObject({ ...expected, data: { reason: expected.reason } })
    expect(isPublicError(error)).toBe(true)
    return true
  }
}
