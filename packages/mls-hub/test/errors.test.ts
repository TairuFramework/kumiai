import { RequestError, RequestTimeoutError, ServerAuthenticationError } from '@enkaku/client'
import { EnkakuErrors } from '@enkaku/protocol'
import {
  AuthorizationDeniedError,
  HubErrors,
  KeyPackageQuotaExceededError,
  RateLimitedError,
  TopicDeniedError,
} from '@kumiai/hub-protocol'
import { CodedError } from '@sozai/error'
import { expect, test } from 'vitest'

import { attempt, HubRefusedError, HubRetryableError, toRetryableOrThrow } from '../src/errors.js'

test.each([
  [new RequestError(HubErrors.params('NOT_SUBSCRIBED')), 'retryable'],
  [new RequestError(HubErrors.params('RETENTION_EXCEEDED')), 'retryable'],
  [new RequestError(HubErrors.params('INVALID_PAYLOAD')), 'refused'],
  [new RequestError(HubErrors.params('EPOCH_KEY_MISMATCH')), 'retryable'],
  [new RequestError(HubErrors.params('PROOF_REQUIRED')), 'retryable'],
  [new RequestError(HubErrors.params('INVALID_STATEMENT')), 'retryable'],
  [new RequestError(HubErrors.params('AUTHORIZATION_DENIED')), 'refused'],
  [new RequestError(HubErrors.params('TOPIC_DENIED')), 'refused'],
  [new RequestError(HubErrors.params('NODE_UNKNOWN')), 'retryable'],
  [new RequestError(HubErrors.params('TOPIC_NOT_BOUND')), 'retryable'],
  [new RequestError(HubErrors.params('HEAD_MISMATCH')), 'retryable'],
  [new RequestError(HubErrors.params('CHAIN_EXISTS')), 'retryable'],
  [new RequestError(HubErrors.params('TOPIC_IN_USE')), 'retryable'],
  [new RequestError(HubErrors.params('STALE_EPOCH')), 'retryable'],
  [new RequestError(HubErrors.params('SUPERSEDED')), 'retryable'],
  [new RequestError(HubErrors.params('CONTROLLER_STALE')), 'retryable'],
  [new RequestError(HubErrors.params('KEYPACKAGE_QUOTA')), 'retryable'],
  [new RequestError(HubErrors.params('SUBSCRIPTION_QUOTA')), 'retryable'],
  [new RequestError(HubErrors.params('KEYPACKAGE_FETCH_LIMIT')), 'retryable'],
  [new RequestError(HubErrors.params('RATE_LIMITED')), 'retryable'],
  [new RequestError(HubErrors.params('WAKE_NOT_SUPPORTED')), 'retryable'],
  [new RequestError(HubErrors.params('STALE_VIEW')), 'retryable'],
  [new RequestError(EnkakuErrors.params('HANDLER_FAILED')), 'retryable'],
  [new RequestError(EnkakuErrors.params('TOKEN_EXPIRED')), 'refused'],
  [new RequestError(EnkakuErrors.params('ACCESS_DENIED')), 'refused'],
  [new RequestError(EnkakuErrors.params('CONTROLLER_LIMIT')), 'retryable'],
  [new RequestError(EnkakuErrors.params('HANDLER_LIMIT')), 'retryable'],
  [new RequestError(EnkakuErrors.params('HANDLER_TIMEOUT')), 'retryable'],
  [new RequestError(EnkakuErrors.params('MESSAGE_TOO_LARGE')), 'refused'],
  [new RequestError(EnkakuErrors.params('ENCRYPTION_REQUIRED')), 'retryable'],
  [new RequestError(EnkakuErrors.params('INVALID_MESSAGE')), 'refused'],
  [new RequestError(EnkakuErrors.params('INVALID_MESSAGE_TIME')), 'retryable'],
  [new RequestError(EnkakuErrors.params('REPLAY_DETECTED')), 'retryable'],
  [new RequestError(EnkakuErrors.params('REQUEST_ABORTED')), 'retryable'],
  [new RequestError(EnkakuErrors.params('DOCUMENT_MISSING')), 'retryable'],
  [new RequestError(EnkakuErrors.params('NO_HANDLER')), 'retryable'],
  [new RequestError(EnkakuErrors.params('INVALID_ERROR_REPLY')), 'retryable'],
  [new RequestError(EnkakuErrors.params('REPLY_UNSIGNED')), 'retryable'],
  [new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' }), 'retryable'],
  [new RequestError(EnkakuErrors.params('REPLY_INVALID_SIGNATURE')), 'retryable'],
  [new ServerAuthenticationError({ reason: 'REPLY_INVALID_SIGNATURE' }), 'retryable'],
  [new RequestError(EnkakuErrors.params('REPLY_IDENTITY_MISMATCH')), 'retryable'],
  [new ServerAuthenticationError({ reason: 'REPLY_IDENTITY_MISMATCH' }), 'retryable'],
  [new RequestError(EnkakuErrors.params('REPLY_UNBOUND')), 'retryable'],
  [new ServerAuthenticationError({ reason: 'REPLY_UNBOUND' }), 'retryable'],
  [new RequestError(EnkakuErrors.params('CONNECTION_FAILED')), 'retryable'],
  [new RequestError(EnkakuErrors.params('CONNECTION_LOST')), 'retryable'],
  [new RequestError(EnkakuErrors.params('CLIENT_CLOSED')), 'retryable'],
  [new RequestError({ code: 'EK02', data: { reason: 'HTTP_INVALID' } }), 'retryable'],
  [new RequestError({ code: 'EK03', data: { reason: 'HTTP_UNAUTHENTICATED' } }), 'retryable'],
  [new RequestError({ code: 'EK04', data: { reason: 'HTTP_DENIED' } }), 'retryable'],
  [new RequestError({ code: 'EK05', data: { reason: 'HTTP_NOT_FOUND' } }), 'retryable'],
  [new RequestError({ code: 'EK07', data: { reason: 'HTTP_LIMITED' } }), 'retryable'],
  [new RequestError({ code: 'EK09', data: { reason: 'HTTP_OUTCOME_UNKNOWN' } }), 'retryable'],
  [new RequestTimeoutError('subscribe', 10), 'retryable'],
  [new AuthorizationDeniedError(), 'refused'],
  [new TopicDeniedError(), 'refused'],
  [new Error('wrapper', { cause: new AuthorizationDeniedError() }), 'retryable'],
  [new Error('wrapper', { cause: new TopicDeniedError() }), 'retryable'],
  [new CodedError({ code: 'KK04', data: { reason: 'VAULT_NOT_AUTHORIZED' } }), 'retryable'],
  [new CodedError({ code: 'KK03', data: { reason: 'VAULT_KEY_LOCKED' } }), 'retryable'],
  [new Error('plain'), 'retryable'],
  ['failure', 'retryable'],
  [undefined, 'retryable'],
] as const)('classifies %s as %s', (cause, outcome) => {
  if (outcome === 'refused') {
    expect(() => toRetryableOrThrow(cause, 'status')).toThrow(HubRefusedError)
    expect(() => toRetryableOrThrow(cause, 'status')).toThrow(
      expect.objectContaining({ cause, stage: 'status' }),
    )
  } else {
    const error = toRetryableOrThrow(cause, 'upload')
    expect(error).toBeInstanceOf(HubRetryableError)
    expect(error.stage).toBe('upload')
    expect(error.cause).toBe(cause)
    expect(error).not.toHaveProperty('code')
  }
})

test('messages identify the direct failure and preserve the original cause', () => {
  const quota = toRetryableOrThrow(new KeyPackageQuotaExceededError('full'), 'upload')
  expect(HubErrors.is(quota, 'KEYPACKAGE_QUOTA')).toBe(true)
  expect(quota.message).toBe(
    'mls-hub: the hub could not complete the upload request (KM07:KEYPACKAGE_QUOTA); retry later',
  )
  expect(toRetryableOrThrow(new Error('socket closed'), 'status').message).toBe(
    'mls-hub: the hub could not complete the status request; retry later',
  )
  for (const error of [
    new RateLimitedError(),
    new RequestError(HubErrors.params('RATE_LIMITED')),
  ]) {
    expect(HubErrors.is(toRetryableOrThrow(error, 'upload'), 'RATE_LIMITED')).toBe(true)
  }
  try {
    toRetryableOrThrow(new AuthorizationDeniedError(), 'upload')
    expect.unreachable()
  } catch (error) {
    expect(error).toBeInstanceOf(HubRefusedError)
    expect(error).not.toHaveProperty('code')
    expect(HubErrors.is(error, 'AUTHORIZATION_DENIED')).toBe(true)
    expect(error).toMatchObject({
      stage: 'upload',
      message: 'mls-hub: the hub refused the upload request (KM04:AUTHORIZATION_DENIED)',
    })
  }
})

test('a refusal throws through rather than becoming an error Result', async () => {
  await expect(
    attempt({
      stage: 'upload',
      call: () => Promise.reject(new AuthorizationDeniedError('denied')),
      pruneNow: () => Promise.resolve(),
    }),
  ).rejects.toBeInstanceOf(HubRefusedError)
})
