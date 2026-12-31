import {
  ClientErrors,
  RequestError,
  RequestTimeoutError,
  ServerAuthenticationError,
} from '@enkaku/client'
import { HTTPTransportErrors } from '@enkaku/http-fetch'
import { EnkakuErrors } from '@enkaku/protocol'
import { AuthorizationDeniedError, HubErrors, TopicDeniedError } from '@kumiai/hub-protocol'
import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { isAccessDenied, isHubReply, isPermanentSubscribeFailure } from '../src/hub-errors.js'
import { HubClientErrors, HubProtocolError, HubStoreChangedError } from '../src/index.js'

const clientURL = new URL('./error.js?second-copy', import.meta.resolve('@enkaku/client'))
const second: typeof import('@enkaku/client') = await import(clientURL.href)
expect(second.RequestError).not.toBe(RequestError)

test('store changes carry an internal conflict without a cause', () => {
  const error = new HubStoreChangedError({ expectedStoreID: 'a', observedStoreID: 'b' })
  expect(HubClientErrors.isDirect(error, 'HUB_STORE_CHANGED')).toBe(true)
  expect(error.category).toBe('conflict')
  expect(error).not.toHaveProperty('cause')
})

test('a wrong reply has an unknown outcome and is not an answer of the hub', () => {
  const error = new HubProtocolError({
    procedure: 'hub/v1/publish',
    message: 'Invalid hub/v1/publish response',
    issues: [{ message: 'must be string', path: ['sequenceID'] }],
  })
  expect(HubClientErrors.isDirect(error, 'HUB_REPLY_INVALID')).toBe(true)
  expect(error).toMatchObject({
    name: 'HubProtocolError',
    message: 'Invalid hub/v1/publish response',
    category: 'outcomeUnknown',
    data: { reason: 'HUB_REPLY_INVALID' },
    procedure: 'hub/v1/publish',
    issues: [{ message: 'must be string', path: ['sequenceID'] }],
  })
  expect(isPublicError(error)).toBe(false)
  expect(isHubReply(error)).toBe(false)
})

test.each([
  [new RequestError(HubErrors.params('NOT_SUBSCRIBED')), true, false, false],
  [new RequestError(HubErrors.params('RETENTION_EXCEEDED')), true, false, true],
  [new RequestError(HubErrors.params('INVALID_PAYLOAD')), true, false, false],
  [new RequestError(HubErrors.params('EPOCH_KEY_MISMATCH')), true, false, false],
  [new RequestError(HubErrors.params('PROOF_REQUIRED')), true, false, false],
  [new RequestError(HubErrors.params('INVALID_STATEMENT')), true, false, false],
  [new RequestError(HubErrors.params('AUTHORIZATION_DENIED')), true, true, false],
  [new RequestError(HubErrors.params('TOPIC_DENIED')), true, false, true],
  [new RequestError(HubErrors.params('NODE_UNKNOWN')), true, false, false],
  [new RequestError(HubErrors.params('TOPIC_NOT_BOUND')), true, false, false],
  [new RequestError(HubErrors.params('HEAD_MISMATCH')), true, false, false],
  [new RequestError(HubErrors.params('CHAIN_EXISTS')), true, false, false],
  [new RequestError(HubErrors.params('TOPIC_IN_USE')), true, false, false],
  [new RequestError(HubErrors.params('STALE_EPOCH')), true, false, false],
  [new RequestError(HubErrors.params('SUPERSEDED')), true, false, false],
  [new RequestError(HubErrors.params('CONTROLLER_STALE')), true, false, false],
  [new RequestError(HubErrors.params('KEYPACKAGE_QUOTA')), true, false, false],
  [new RequestError(HubErrors.params('SUBSCRIPTION_QUOTA')), true, false, false],
  [new RequestError(HubErrors.params('KEYPACKAGE_FETCH_LIMIT')), true, false, false],
  [new RequestError(HubErrors.params('RATE_LIMITED')), true, false, false],
  [new RequestError(HubErrors.params('WAKE_NOT_SUPPORTED')), true, false, false],
  [new RequestError(HubErrors.params('STALE_VIEW')), true, false, false],
  [new RequestError(EnkakuErrors.params('HANDLER_FAILED')), true, false, false],
  [new RequestError(EnkakuErrors.params('TOKEN_EXPIRED')), true, true, false],
  [new RequestError(EnkakuErrors.params('ACCESS_DENIED')), true, true, false],
  [new RequestError(EnkakuErrors.params('CONTROLLER_LIMIT')), true, false, false],
  [new RequestError(EnkakuErrors.params('HANDLER_LIMIT')), true, false, false],
  [new RequestError(EnkakuErrors.params('HANDLER_TIMEOUT')), true, false, false],
  [new RequestError(EnkakuErrors.params('MESSAGE_TOO_LARGE')), true, false, false],
  [new RequestError(EnkakuErrors.params('ENCRYPTION_REQUIRED')), true, false, false],
  [new RequestError(EnkakuErrors.params('INVALID_MESSAGE')), true, false, false],
  [new RequestError(EnkakuErrors.params('INVALID_MESSAGE_TIME')), true, false, false],
  [new RequestError(EnkakuErrors.params('REPLAY_DETECTED')), true, false, false],
  [new RequestError(EnkakuErrors.params('REQUEST_ABORTED')), true, false, false],
  [new RequestError(EnkakuErrors.params('DOCUMENT_MISSING')), true, false, false],
  [new RequestError(EnkakuErrors.params('NO_HANDLER')), true, false, false],
  [new RequestError(EnkakuErrors.params('INVALID_ERROR_REPLY')), true, false, false],
  [new RequestError(EnkakuErrors.params('REPLY_UNSIGNED')), true, false, false],
  [new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' }), false, false, false],
  [new RequestError(EnkakuErrors.params('REPLY_INVALID_SIGNATURE')), true, false, false],
  [new ServerAuthenticationError({ reason: 'REPLY_INVALID_SIGNATURE' }), false, false, false],
  [new RequestError(EnkakuErrors.params('REPLY_IDENTITY_MISMATCH')), true, false, false],
  [new ServerAuthenticationError({ reason: 'REPLY_IDENTITY_MISMATCH' }), false, true, false],
  [new RequestError(EnkakuErrors.params('REPLY_UNBOUND')), true, false, false],
  [new ServerAuthenticationError({ reason: 'REPLY_UNBOUND' }), false, false, false],
  [new RequestError(EnkakuErrors.params('CONNECTION_FAILED')), false, false, false],
  [new RequestError(EnkakuErrors.params('CONNECTION_LOST')), false, false, false],
  [new RequestError(EnkakuErrors.params('CLIENT_CLOSED')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_INVALID')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_UNAUTHENTICATED')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_DENIED')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_NOT_FOUND')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_LIMITED')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_OUTCOME_UNKNOWN')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_RESPONSE_TOO_LARGE')), false, false, false],
  [new RequestError(HTTPTransportErrors.params('HTTP_RESPONSE_UNREADABLE')), false, false, false],
  [ClientErrors.create('INVALID_SERVER_ID'), false, false, false],
  [new RequestError(EnkakuErrors.params('REQUEST_TIMEOUT')), false, false, false],
  [new RequestTimeoutError('subscribe', 10), false, false, false],
  [new RequestError({ code: 'ZZ02', data: { reason: 'LATER_REASON' } }), true, false, false],
  [new second.RequestError(HubErrors.params('NOT_SUBSCRIBED')), true, false, false],
  [new second.RequestError(EnkakuErrors.params('HANDLER_FAILED')), true, false, false],
  [new second.RequestError(HTTPTransportErrors.params('HTTP_DENIED')), false, false, false],
  [new second.ConnectionError(EnkakuErrors.params('CONNECTION_LOST')), false, false, false],
  [new second.RequestTimeoutError('subscribe', 10), false, false, false],
  [new second.ServerAuthenticationError({ reason: 'REPLY_IDENTITY_MISMATCH' }), false, true, false],
  [new AuthorizationDeniedError(), true, true, false],
  [new TopicDeniedError(), true, false, true],
  [new Error('wrapper', { cause: new AuthorizationDeniedError() }), false, false, false],
  [new Error('wrapper', { cause: new TopicDeniedError() }), false, false, false],
  [new CodedError({ code: 'KK04', data: { reason: 'VAULT_NOT_AUTHORIZED' } }), false, false, false],
  [new CodedError({ code: 'KK03', data: { reason: 'VAULT_KEY_LOCKED' } }), false, false, false],
  [new Error('plain'), false, false, false],
  ['failure', false, false, false],
  [undefined, false, false, false],
] as const)('classifies %s', (error, reply, denied, permanent) => {
  expect(isHubReply(error)).toBe(reply)
  expect(isAccessDenied(error)).toBe(denied)
  expect(isPermanentSubscribeFailure(error)).toBe(permanent)
})
