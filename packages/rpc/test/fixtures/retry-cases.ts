import {
  ConnectionError,
  RequestError,
  RequestTimeoutError,
  ServerAuthenticationError,
} from '@enkaku/client'
import { HTTPTransportErrors, ResponseError } from '@enkaku/http-fetch'
import { EnkakuErrors } from '@enkaku/protocol'
import { DIDDocumentMissingError, TokenErrors } from '@kokuin/token'
import { HubProtocolError } from '@kumiai/hub-client'
import {
  type HubErrorReason,
  HubErrors,
  RateLimitedError,
  StaleEpochError,
  StaleViewError,
} from '@kumiai/hub-protocol'
import { expect } from 'vitest'

import { HubActivationError } from '../../src/errors.js'

const clientURL = new URL('./error.js?second-copy', import.meta.resolve('@enkaku/client'))
const second: typeof import('@enkaku/client') = await import(clientURL.href)
expect(second.RequestError).not.toBe(RequestError)

type Decision = 'same' | 'lost' | 'refresh' | 'blocked'
type RetryCase = [unknown, boolean, Decision]
const hub: Record<HubErrorReason, Decision> = {
  SUPERSEDED: 'lost',
  HEAD_MISMATCH: 'lost',
  RATE_LIMITED: 'same',
  STALE_EPOCH: 'refresh',
  CONTROLLER_STALE: 'refresh',
  NODE_UNKNOWN: 'refresh',
  TOPIC_NOT_BOUND: 'refresh',
  NOT_SUBSCRIBED: 'blocked',
  RETENTION_EXCEEDED: 'blocked',
  INVALID_PAYLOAD: 'blocked',
  EPOCH_KEY_MISMATCH: 'blocked',
  PROOF_REQUIRED: 'blocked',
  INVALID_STATEMENT: 'blocked',
  AUTHORIZATION_DENIED: 'blocked',
  TOPIC_DENIED: 'blocked',
  CHAIN_EXISTS: 'blocked',
  TOPIC_IN_USE: 'blocked',
  KEYPACKAGE_QUOTA: 'blocked',
  SUBSCRIPTION_QUOTA: 'blocked',
  KEYPACKAGE_FETCH_LIMIT: 'blocked',
  WAKE_NOT_SUPPORTED: 'blocked',
}
export const retryCases: Array<RetryCase> = [
  [new RequestTimeoutError('hub/v1/chain/info', 1000), true, 'same'],
  [new second.RequestTimeoutError('hub/v1/chain/info', 1000), true, 'same'],
  [new second.RequestError(EnkakuErrors.params('HANDLER_FAILED')), true, 'same'],
  [new second.RequestError(EnkakuErrors.params('ACCESS_DENIED')), false, 'same'],
  [new second.RequestError(EnkakuErrors.params('HANDLER_LIMIT')), true, 'same'],
  [new second.RequestError(EnkakuErrors.params('REPLAY_DETECTED')), false, 'same'],
  [new second.RequestError(HTTPTransportErrors.params('HTTP_DENIED')), true, 'same'],
  [new Error('Connection replaced'), true, 'same'],
  [
    new HubProtocolError({
      procedure: 'hub/v1/publish',
      message: 'Invalid hub/v1/publish response',
      issues: [],
    }),
    true,
    'same',
  ],
  [TokenErrors.create('INVALID_TOKEN'), false, 'same'],
  [TokenErrors.create('TOKEN_EXPIRED'), false, 'same'],
  [TokenErrors.create('INVALID_SIGNATURE'), false, 'same'],
  [TokenErrors.create('ISSUER_RESOLUTION_FAILED'), true, 'same'],
  [new RequestError({ code: 'ZZ02', data: { reason: 'LATER_REASON' } }), false, 'same'],
  [new DIDDocumentMissingError('did:peer:4'), false, 'blocked'],
  [new StaleViewError(), false, 'blocked'],
  [new TypeError(), false, 'blocked'],
  ['Connection replaced', false, 'blocked'],
  [new HubActivationError({ phase: 'binding', cause: new RateLimitedError() }), false, 'blocked'],
  [new HubActivationError({ phase: 'binding', cause: new StaleEpochError() }), false, 'blocked'],
]
for (const reason of Object.keys(hub) as Array<HubErrorReason>) {
  for (const error of [HubErrors.create(reason), new RequestError(HubErrors.params(reason))]) {
    retryCases.push([error, reason === 'RATE_LIMITED', hub[reason]])
  }
}
for (const reason of [
  'HANDLER_FAILED',
  'HANDLER_LIMIT',
  'CONTROLLER_LIMIT',
  'HANDLER_TIMEOUT',
  'REQUEST_ABORTED',
  'NO_HANDLER',
] as const) {
  retryCases.push([new RequestError(EnkakuErrors.params(reason)), true, 'same'])
}
for (const reason of [
  'ACCESS_DENIED',
  'TOKEN_EXPIRED',
  'MESSAGE_TOO_LARGE',
  'ENCRYPTION_REQUIRED',
  'INVALID_MESSAGE',
  'INVALID_MESSAGE_TIME',
  'DOCUMENT_MISSING',
  'REPLAY_DETECTED',
  'INVALID_ERROR_REPLY',
] as const) {
  retryCases.push([new RequestError(EnkakuErrors.params(reason)), false, 'same'])
}
for (const reason of ['CONNECTION_FAILED', 'CONNECTION_LOST', 'CLIENT_CLOSED'] as const) {
  retryCases.push([new second.ConnectionError(EnkakuErrors.params(reason)), true, 'same'])
  retryCases.push([new ConnectionError(EnkakuErrors.params(reason)), true, 'same'])
}
for (const reason of [
  'REPLY_UNSIGNED',
  'REPLY_INVALID_SIGNATURE',
  'REPLY_IDENTITY_MISMATCH',
  'REPLY_UNBOUND',
] as const) {
  retryCases.push(
    [new second.ServerAuthenticationError({ reason }), false, 'blocked'],
    [new ServerAuthenticationError({ reason }), false, 'blocked'],
    [new RequestError(EnkakuErrors.params(reason)), false, 'same'],
  )
}
for (const reason of [
  'HTTP_INVALID',
  'HTTP_UNAUTHENTICATED',
  'HTTP_DENIED',
  'HTTP_NOT_FOUND',
  'HTTP_LIMITED',
  'HTTP_OUTCOME_UNKNOWN',
] as const) {
  retryCases.push([new RequestError(HTTPTransportErrors.params(reason)), true, 'same'])
}
for (const status of [400, 401, 403, 404, 429, 500])
  retryCases.push([new ResponseError(new Response(null, { status })), true, 'same'])
