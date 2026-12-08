import { describe, expect, test } from 'vitest'

import {
  AuthorizationDeniedError,
  ChainExistsError,
  ControllerStaleError,
  EpochKeyMismatchError,
  HUB_ERROR_CODES,
  hubErrorCodeOf,
  hubErrorFromCode,
  InvalidPayloadError,
  InvalidStatementError,
  KeyPackageFetchLimitError,
  KeyPackageQuotaExceededError,
  NodeUnknownError,
  ProofRequiredError,
  RateLimitedError,
  StaleEpochError,
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicInUseError,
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
