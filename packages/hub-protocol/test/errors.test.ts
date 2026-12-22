import { fromErrorObject, isPublicError, toErrorObject } from '@sozai/error'
import { expect, test } from 'vitest'

import {
  AuthorizationDeniedError,
  ChainExistsError,
  ControllerStaleError,
  EpochKeyMismatchError,
  getHubErrorReason,
  HeadMismatchError,
  HubError,
  HubErrors,
  hubRetryKind,
  InvalidPayloadError,
  InvalidStatementError,
  KeyPackageFetchLimitError,
  KeyPackageQuotaExceededError,
  NodeUnknownError,
  NotSubscribedError,
  ProofRequiredError,
  RateLimitedError,
  RetentionExceededError,
  StaleEpochError,
  StaleViewError,
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicDeniedError,
  TopicInUseError,
  TopicNotBoundError,
  WakeNotSupportedError,
} from '../src/index.js'

const cases = [
  { ErrorClass: HeadMismatchError, code: 'KM06', reason: 'HEAD_MISMATCH', retry: 'rebuild' },
  { ErrorClass: NotSubscribedError, code: 'KM02', reason: 'NOT_SUBSCRIBED', retry: null },
  { ErrorClass: RetentionExceededError, code: 'KM02', reason: 'RETENTION_EXCEEDED', retry: null },
  { ErrorClass: InvalidPayloadError, code: 'KM02', reason: 'INVALID_PAYLOAD', retry: null },
  {
    ErrorClass: AuthorizationDeniedError,
    code: 'KM04',
    reason: 'AUTHORIZATION_DENIED',
    retry: null,
  },
  { ErrorClass: TopicDeniedError, code: 'KM04', reason: 'TOPIC_DENIED', retry: null },
  {
    ErrorClass: KeyPackageQuotaExceededError,
    code: 'KM07',
    reason: 'KEYPACKAGE_QUOTA',
    retry: null,
  },
  {
    ErrorClass: SubscriptionQuotaExceededError,
    code: 'KM07',
    reason: 'SUBSCRIPTION_QUOTA',
    retry: null,
  },
  {
    ErrorClass: KeyPackageFetchLimitError,
    code: 'KM07',
    reason: 'KEYPACKAGE_FETCH_LIMIT',
    retry: null,
  },
  { ErrorClass: WakeNotSupportedError, code: 'KM11', reason: 'WAKE_NOT_SUPPORTED', retry: null },
  { ErrorClass: RateLimitedError, code: 'KM07', reason: 'RATE_LIMITED', retry: 'same' },
  { ErrorClass: ChainExistsError, code: 'KM06', reason: 'CHAIN_EXISTS', retry: null },
  { ErrorClass: TopicInUseError, code: 'KM06', reason: 'TOPIC_IN_USE', retry: null },
  { ErrorClass: StaleEpochError, code: 'KM06', reason: 'STALE_EPOCH', retry: 'refresh' },
  { ErrorClass: SupersededError, code: 'KM06', reason: 'SUPERSEDED', retry: null },
  { ErrorClass: NodeUnknownError, code: 'KM05', reason: 'NODE_UNKNOWN', retry: 'conditional' },
  { ErrorClass: ControllerStaleError, code: 'KM06', reason: 'CONTROLLER_STALE', retry: 'refresh' },
  { ErrorClass: EpochKeyMismatchError, code: 'KM02', reason: 'EPOCH_KEY_MISMATCH', retry: null },
  { ErrorClass: TopicNotBoundError, code: 'KM05', reason: 'TOPIC_NOT_BOUND', retry: 'conditional' },
  { ErrorClass: ProofRequiredError, code: 'KM02', reason: 'PROOF_REQUIRED', retry: null },
  { ErrorClass: InvalidStatementError, code: 'KM02', reason: 'INVALID_STATEMENT', retry: null },
] as const

test.each(cases)(
  '$reason preserves the refusal across the wire',
  ({ ErrorClass, code, reason, retry }) => {
    const cause = new Error('private')
    const error = new ErrorClass('refused', { cause })
    expect(error).toBeInstanceOf(HubError)
    expect(error.name).toBe(ErrorClass.name)
    expect(error.code).toBe(code)
    expect(error.reason).toBe(reason)
    expect(error.message).toBe('refused')
    expect(error.cause).toBe(cause)
    expect(new ErrorClass().message).toBe('')
    expect(isPublicError(error)).toBe(true)
    expect(getHubErrorReason(error)).toBe(reason)
    expect(hubRetryKind(reason)).toBe(retry)
    const rebuilt = fromErrorObject(toErrorObject(error))
    expect(rebuilt.code).toBe(code)
    expect(rebuilt.message).toBe('refused')
    expect(rebuilt.cause).toBeUndefined()
    expect(isPublicError(rebuilt)).toBe(false)
    expect(getHubErrorReason(rebuilt)).toBe(reason)
    expect(getHubErrorReason(new Error('failed', { cause: error }))).toBeNull()
  },
)

test('only the listed refusals are public', () => {
  expect(Object.keys(HubErrors.definitions).sort()).toEqual(
    [...cases.map((row) => row.reason), 'STALE_VIEW'].sort(),
  )
  const cause = new Error('private')
  const error = new StaleViewError('stale', { cause })
  expect(error.name).toBe('StaleViewError')
  expect(error.message).toBe('stale')
  expect(error.cause).toBe(cause)
  expect(new StaleViewError().message).toBe('')
  expect(error.code).toBe('KM06')
  expect(error.reason).toBe('STALE_VIEW')
  expect(isPublicError(error)).toBe(false)
  expect(getHubErrorReason(error)).toBeNull()
})

test('ignores foreign and unknown reasons', () => {
  for (const [code, reason] of [
    ['EK04', 'ACCESS_DENIED'],
    ['EK04', 'TOPIC_DENIED'],
    ['KM04', 'UNKNOWN'],
    ['KM04', 'constructor'],
  ] as const) {
    expect(getHubErrorReason({ code, data: { reason } })).toBeNull()
  }
})

test.each([...cases, { ErrorClass: StaleViewError, reason: 'STALE_VIEW' }])(
  '$reason distinguishes an omitted cause from explicit undefined',
  ({ ErrorClass }) => {
    expect(Object.hasOwn(new ErrorClass(), 'cause')).toBe(false)
    const error = new ErrorClass('', { cause: undefined })
    expect(Object.hasOwn(error, 'cause')).toBe(true)
    expect(error.cause).toBeUndefined()
  },
)
