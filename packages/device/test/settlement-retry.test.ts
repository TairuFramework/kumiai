import { RequestError, RequestTimeoutError, ServerAuthenticationError } from '@enkaku/client'
import { HubClientErrors } from '@kumiai/hub-client'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { HubActivationError, PeerErrors } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { expect, test } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import { HubChangingError, HubUnavailableError } from '../src/errors.js'
import { SettlementHookError } from '../src/hook-errors.js'
import { isRetryableSettlementError } from '../src/settlement-retry.js'

const clientURL = new URL('./error.js?second-copy', import.meta.resolve('@enkaku/client'))
const second: typeof import('@enkaku/client') = await import(clientURL.href)
expect(second.RequestError).not.toBe(RequestError)
const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  WRITE_INTERRUPTED: 'outcomeUnknown',
  WRITE_REFUSED: 'invalid',
})
const activation = (cause: unknown) => new HubActivationError({ phase: 'registration', cause })

test.each([
  ['a failed hook', new SettlementHookError('hook')],
  ['a hub that did not answer', new HubUnavailableError('hub')],
  ['an unknown commit outcome', new HubUnavailableError('hub', { outcomeUnknown: true })],
  ['settlement without progress', DeviceErrors.create('SETTLEMENT_PENDING')],
  ['a changed hub identity', DeviceErrors.create('HUB_IDENTITY_MISMATCH')],
  ['a hub without a known DID', DeviceErrors.create('HUB_DID_UNAVAILABLE')],
  ['a required recovery', PeerErrors.create('RECOVERY_REQUIRED')],
  ['a hub refusal', new HeadMismatchError('head')],
  ['a request timeout', new RequestTimeoutError('hub/v1/publish', 1)],
  [
    'a request timeout from another copy of the client',
    new second.RequestTimeoutError('hub/v1/publish', 1),
  ],
  [
    'a failed handler from another copy of the client',
    new second.RequestError({ code: 'EK01', data: { reason: 'HANDLER_FAILED' } }),
  ],
  [
    'a reply with a code from a later hub',
    new RequestError({ code: 'ZZ02', data: { reason: 'LATER_REASON' } }),
  ],
  ['storage that lost its connection', StorageErrors.create('CONNECTION_DOWN')],
  ['storage that lost its connection during a write', StorageErrors.create('WRITE_INTERRUPTED')],
  [
    'storage that lost its connection inside a host error',
    new Error('write failed', { cause: StorageErrors.create('CONNECTION_DOWN') }),
  ],
  ['an activation whose request timed out', activation(new RequestTimeoutError('register', 1))],
  [
    'an activation that never reached the hub',
    activation(HubClientErrors.create('HUB_CONNECTION_REPLACED')),
  ],
  ['a connection replaced before sending', HubClientErrors.create('HUB_CONNECTION_REPLACED')],
  ['a connection replaced after sending', HubClientErrors.create('HUB_REQUEST_INTERRUPTED')],
  [
    'an interrupted activation',
    new HubActivationError({ phase: 'proof', cause: 'changed', interrupted: true }),
  ],
  [
    'an activation that lost its connection',
    new HubActivationError({
      phase: 'registration',
      cause: HubClientErrors.create('HUB_REQUEST_INTERRUPTED'),
    }),
  ],
  ['a failed fetch', new TypeError('fetch failed')],
])('settlement is retried after %s', (_name, error) => {
  expect(isRetryableSettlementError(error)).toBe(true)
})

test.each([
  ['host text that names a connection', new Error('database connection lost')],
  ['host text that names a transport', new Error('transport closed')],
  ['storage that refused a write', StorageErrors.create('WRITE_REFUSED')],
  [
    'an activation with an unauthenticated reply',
    activation(new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' })),
  ],
  ['an unauthenticated reply', new second.ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' })],
  [
    'a settlement write that may have been applied',
    DeviceErrors.create('SETTLEMENT_WRITE_INTERRUPTED', {
      cause: StorageErrors.create('WRITE_INTERRUPTED'),
    }),
  ],
  ['a group that is rejoining', DeviceErrors.create('GROUP_REJOINING')],
  ['a group stopped by a rejoin', DeviceErrors.create('GROUP_REJOIN_INTERRUPTED')],
  ['a group that is changing its hub', new HubChangingError('hub')],
  ['a group stopped by a hub change', new HubChangingError('hub', { interrupted: true })],
  ['an ended receive lane', DeviceErrors.create('HUB_RECEIVE_ENDED')],
  ['an interrupted recovery', PeerErrors.create('RECOVERY_INTERRUPTED')],
  ['a missing group record', DeviceErrors.create('GROUP_RECORD_MISSING')],
  ['a refused configuration', new HubActivationError({ phase: 'configuration', cause: 'missing' })],
  ['a closed log', PeerErrors.create('LOG_CLOSED')],
  ['a copied reason without a code', { data: { reason: 'RECOVERY_REQUIRED' } }],
])('settlement is not retried after %s', (_name, error) => {
  expect(isRetryableSettlementError(error)).toBe(false)
})
