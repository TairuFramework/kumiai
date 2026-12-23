import { RequestTimeoutError } from '@enkaku/client'
import { HubClientErrors } from '@kumiai/hub-client'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { HubActivationError, PeerErrors } from '@kumiai/rpc'
import { expect, test } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import { HubUnavailableError } from '../src/errors.js'
import { SettlementHookError } from '../src/hook-errors.js'
import { isRetryableSettlementError } from '../src/settlement-retry.js'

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
  ['a missing group record', DeviceErrors.create('GROUP_RECORD_MISSING')],
  ['a refused configuration', new HubActivationError({ phase: 'configuration', cause: 'missing' })],
  ['a closed log', PeerErrors.create('LOG_CLOSED')],
  ['a copied reason without a code', { data: { reason: 'RECOVERY_REQUIRED' } }],
])('settlement is not retried after %s', (_name, error) => {
  expect(isRetryableSettlementError(error)).toBe(false)
})
