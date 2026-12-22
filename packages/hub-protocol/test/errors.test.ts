import { describe, expect, test } from 'vitest'

import type { HubErrorCode } from '../src/errors.js'
import {
  AuthorizationDeniedError,
  ChainExistsError,
  ControllerStaleError,
  EpochKeyMismatchError,
  HeadMismatchError,
  HUB_ERROR_CODES,
  HubError,
  hubErrorCodeOf,
  hubErrorFromCode,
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
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicDeniedError,
  TopicInUseError,
  TopicNotBoundError,
  WakeNotSupportedError,
} from '../src/errors.js'

describe('InvalidPayloadError', () => {
  test('has a stable code and round-trips through the wire code', () => {
    expect(HUB_ERROR_CODES.invalidPayload).toBe('HUB_INVALID_PAYLOAD')

    const error = new InvalidPayloadError('bad base64')
    expect(error.name).toBe('InvalidPayloadError')
    expect(hubErrorCodeOf(error)).toBe('HUB_INVALID_PAYLOAD')

    const rebuilt = hubErrorFromCode({ code: 'HUB_INVALID_PAYLOAD', message: 'bad base64' })
    expect(rebuilt).toBeInstanceOf(InvalidPayloadError)
    expect(rebuilt?.message).toBe('bad base64')
  })
})

describe('DoS-hardening hub errors round-trip through their wire codes', () => {
  const cases = [
    [
      new AuthorizationDeniedError('no'),
      HUB_ERROR_CODES.authorizationDenied,
      'AuthorizationDeniedError',
    ],
    [
      new KeyPackageQuotaExceededError('full'),
      HUB_ERROR_CODES.keyPackageQuota,
      'KeyPackageQuotaExceededError',
    ],
    [
      new SubscriptionQuotaExceededError('full'),
      HUB_ERROR_CODES.subscriptionQuota,
      'SubscriptionQuotaExceededError',
    ],
    [
      new KeyPackageFetchLimitError('slow down'),
      HUB_ERROR_CODES.keyPackageFetchLimit,
      'KeyPackageFetchLimitError',
    ],
  ] as const

  test.each(cases)('%o carries %s and rebuilds with name %s', (error, code, name) => {
    expect(hubErrorCodeOf(error)).toBe(code)
    const rebuilt = hubErrorFromCode({ code, message: error.message })
    expect(rebuilt).toBeInstanceOf(Error)
    expect(rebuilt?.name).toBe(name)
    expect(rebuilt?.message).toBe(error.message)
  })
})

describe('WakeNotSupportedError', () => {
  test('crosses the wire as HUB_WAKE_NOT_SUPPORTED', () => {
    expect(HUB_ERROR_CODES.wakeNotSupported).toBe('HUB_WAKE_NOT_SUPPORTED')
    expect(hubErrorCodeOf(new WakeNotSupportedError('no wake'))).toBe('HUB_WAKE_NOT_SUPPORTED')
    expect(hubErrorFromCode({ code: 'HUB_WAKE_NOT_SUPPORTED', message: 'no wake' })).toBeInstanceOf(
      WakeNotSupportedError,
    )
  })

  test('rebuilds from its code', () => {
    const rebuilt = hubErrorFromCode({ code: HUB_ERROR_CODES.wakeNotSupported, message: 'no wake' })
    expect(rebuilt).toBeInstanceOf(WakeNotSupportedError)
    expect(rebuilt?.message).toBe('no wake')
  })
})

describe('RateLimitedError', () => {
  test('crosses the wire as HUB_RATE_LIMITED', () => {
    expect(HUB_ERROR_CODES.rateLimited).toBe('HUB_RATE_LIMITED')
    expect(hubErrorCodeOf(new RateLimitedError('slow down'))).toBe('HUB_RATE_LIMITED')
    const rebuilt = hubErrorFromCode({ code: 'HUB_RATE_LIMITED', message: 'slow down' })
    expect(rebuilt).toBeInstanceOf(RateLimitedError)
    expect(rebuilt?.message).toBe('slow down')
  })
})

describe('Chain errors', () => {
  const cases = [
    [ChainExistsError, HUB_ERROR_CODES.chainExists, 'HUB_CHAIN_EXISTS'],
    [TopicInUseError, HUB_ERROR_CODES.topicInUse, 'HUB_TOPIC_IN_USE'],
    [StaleEpochError, HUB_ERROR_CODES.staleEpoch, 'HUB_STALE_EPOCH'],
    [SupersededError, HUB_ERROR_CODES.superseded, 'HUB_SUPERSEDED'],
    [NodeUnknownError, HUB_ERROR_CODES.nodeUnknown, 'HUB_NODE_UNKNOWN'],
    [ControllerStaleError, HUB_ERROR_CODES.controllerStale, 'HUB_CONTROLLER_STALE'],
    [EpochKeyMismatchError, HUB_ERROR_CODES.epochKeyMismatch, 'HUB_EPOCH_KEY_MISMATCH'],
    [ProofRequiredError, HUB_ERROR_CODES.proofRequired, 'HUB_PROOF_REQUIRED'],
    [InvalidStatementError, HUB_ERROR_CODES.invalidStatement, 'HUB_INVALID_STATEMENT'],
  ] as const

  test.each(cases)('%o round-trips through %s', (ErrorClass, code, wireCode) => {
    expect(code).toBe(wireCode)

    const error = new ErrorClass('chain operation refused')
    expect(error.name).toBe(ErrorClass.name)
    expect(hubErrorCodeOf(error)).toBe(wireCode)

    const rebuilt = hubErrorFromCode({ code: wireCode, message: error.message })
    expect(rebuilt).toBeInstanceOf(ErrorClass)
    expect(rebuilt?.message).toBe(error.message)
    expect(hubErrorCodeOf(rebuilt)).toBe(wireCode)
  })
})

describe('hub retry classification and typed errors', () => {
  const classes = {
    HUB_HEAD_MISMATCH: HeadMismatchError,
    HUB_NOT_SUBSCRIBED: NotSubscribedError,
    HUB_RETENTION_EXCEEDED: RetentionExceededError,
    HUB_INVALID_PAYLOAD: InvalidPayloadError,
    HUB_AUTHORIZATION_DENIED: AuthorizationDeniedError,
    HUB_TOPIC_DENIED: TopicDeniedError,
    HUB_KEYPACKAGE_QUOTA: KeyPackageQuotaExceededError,
    HUB_SUBSCRIPTION_QUOTA: SubscriptionQuotaExceededError,
    HUB_KEYPACKAGE_FETCH_LIMIT: KeyPackageFetchLimitError,
    HUB_WAKE_NOT_SUPPORTED: WakeNotSupportedError,
    HUB_RATE_LIMITED: RateLimitedError,
    HUB_CHAIN_EXISTS: ChainExistsError,
    HUB_TOPIC_IN_USE: TopicInUseError,
    HUB_STALE_EPOCH: StaleEpochError,
    HUB_SUPERSEDED: SupersededError,
    HUB_NODE_UNKNOWN: NodeUnknownError,
    HUB_CONTROLLER_STALE: ControllerStaleError,
    HUB_EPOCH_KEY_MISMATCH: EpochKeyMismatchError,
    HUB_TOPIC_NOT_BOUND: TopicNotBoundError,
    HUB_PROOF_REQUIRED: ProofRequiredError,
    HUB_INVALID_STATEMENT: InvalidStatementError,
  }

  test.each(Object.values(HUB_ERROR_CODES))(
    '%s preserves its class and exposes its code',
    (code) => {
      const error = hubErrorFromCode({ code, message: 'refused' })
      expect(error).toBeInstanceOf(classes[code])
      expect(error).toBeInstanceOf(HubError)
      expect(error?.code).toBe(code)
      expect(error?.message).toBe('refused')
    },
  )

  test.each(Object.values(HUB_ERROR_CODES))('%s has the required retry kind', (code) => {
    const expected: Partial<Record<HubErrorCode, string>> = {
      HUB_RATE_LIMITED: 'same',
      HUB_STALE_EPOCH: 'refresh',
      HUB_CONTROLLER_STALE: 'refresh',
      HUB_HEAD_MISMATCH: 'rebuild',
      HUB_NODE_UNKNOWN: 'conditional',
      HUB_TOPIC_NOT_BOUND: 'conditional',
    }
    expect(hubRetryKind(code)).toBe(expected[code] ?? null)
  })

  test('direct head mismatch construction preserves its name', () => {
    const error = new HeadMismatchError('x')
    expect(error.name).toBe('HeadMismatchError')
    expect(error.message).toBe('x')
    expect(error.code).toBe('HUB_HEAD_MISMATCH')
  })
})

test('topic refusal preserves its name, message and wire code without retry', () => {
  const error = new TopicDeniedError('host policy refusal')
  expect(HUB_ERROR_CODES.topicDenied).toBe('HUB_TOPIC_DENIED')
  expect(error.name).toBe('TopicDeniedError')
  expect(error).toBeInstanceOf(HubError)
  expect(hubErrorCodeOf(error)).toBe('HUB_TOPIC_DENIED')
  const rebuilt = hubErrorFromCode({ code: error.code, message: error.message })
  expect(rebuilt).toBeInstanceOf(TopicDeniedError)
  expect(rebuilt?.message).toBe(error.message)
  expect(hubRetryKind(error.code)).toBeNull()
})
