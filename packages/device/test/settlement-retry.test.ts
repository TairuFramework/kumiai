import { RequestError, RequestTimeoutError, ServerAuthenticationError } from '@enkaku/client'
import {
  createHTTPHubClient,
  fetchHubInfo,
  HubClient,
  HubClientErrors,
  HubProtocolError,
} from '@kumiai/hub-client'
import { HeadMismatchError } from '@kumiai/hub-protocol'
import { randomDeviceIdentity } from '@kumiai/mls-rpc-testing'
import { HubActivationError, PeerErrors } from '@kumiai/rpc'
import { defineErrors } from '@sozai/error'
import { expect, test } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import { HubChangingError, HubUnavailableError } from '../src/errors.js'
import { SettlementHookError } from '../src/hook-errors.js'
import { isRetryableSettlementError } from '../src/settlement-retry.js'
import { active, hubURL, setup, waitFor } from './fixtures/hub.js'

const clientURL = new URL('./error.js?second-copy', import.meta.resolve('@enkaku/client'))
const second: typeof import('@enkaku/client') = await import(clientURL.href)
expect(second.RequestError).not.toBe(RequestError)
const StorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  WRITE_INTERRUPTED: 'outcomeUnknown',
  WRITE_REFUSED: 'invalid',
})
const activation = (cause: unknown) => new HubActivationError({ phase: 'registration', cause })
const wrongReply = new HubProtocolError({
  procedure: 'hub/v1/publish',
  message: 'Invalid hub/v1/publish response',
  issues: [],
})

test.each([
  ['a failed hook', new SettlementHookError('hook')],
  ['a hub that did not answer', new HubUnavailableError('hub')],
  ['an unknown commit outcome', new HubUnavailableError('hub', { outcomeUnknown: true })],
  ['a wrong reply of the hub', wrongReply],
  ['an activation with a wrong reply', activation(wrongReply)],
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
  ['a hub that cannot be reached', HubClientErrors.create('HUB_UNREACHABLE')],
])('settlement is retried after %s', (_name, error) => {
  expect(isRetryableSettlementError(error)).toBe(true)
})

test.each([
  ['host text that names a connection', new Error('database connection lost')],
  ['host text that names a transport', new Error('transport closed')],
  ['an adapter that fails on its own data', new TypeError('Invalid cursor')],
  ['storage that refused a write', StorageErrors.create('WRITE_REFUSED')],
  [
    'an activation with an unauthenticated reply',
    activation(new ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' })),
  ],
  ['an unauthenticated reply', new second.ServerAuthenticationError({ reason: 'REPLY_UNSIGNED' })],
  ['a group that is rejoining', DeviceErrors.create('GROUP_REJOINING')],
  ['a group stopped by a rejoin', DeviceErrors.create('GROUP_REJOIN_INTERRUPTED')],
  ['a group that is changing its hub', new HubChangingError('hub')],
  ['a group stopped by a hub change', new HubChangingError('hub', { interrupted: true })],
  ['a group that left an unanswering hub', new HubUnavailableError('hub', { interrupted: true })],
  ['an ended receive lane', DeviceErrors.create('HUB_RECEIVE_ENDED')],
  ['an interrupted recovery', PeerErrors.create('RECOVERY_INTERRUPTED')],
  ['a missing group record', DeviceErrors.create('GROUP_RECORD_MISSING')],
  ['a refused configuration', new HubActivationError({ phase: 'configuration', cause: 'missing' })],
  ['a closed log', PeerErrors.create('LOG_CLOSED')],
  ['a copied reason without a code', { data: { reason: 'RECOVERY_REQUIRED' } }],
])('settlement is not retried after %s', (_name, error) => {
  expect(isRetryableSettlementError(error)).toBe(false)
})

const failedFetch = async (): Promise<Response> => {
  throw new TypeError('fetch failed')
}

test.each([
  ['the hub identity lookup', async () => fetchHubInfo({ hubURL, fetch: failedFetch })],
  [
    'a hub request',
    async () => {
      const createClient = createHTTPHubClient({
        identity: await randomDeviceIdentity(),
        fetch: failedFetch,
      })
      const client = new HubClient({ client: await createClient(hubURL) })
      return client.info()
    },
  ],
] as const)('settlement is retried after a failed fetch of %s', async (_name, request) => {
  const error = await request().then(
    () => undefined,
    (reason: unknown) => reason,
  )
  expect(error).toBeInstanceOf(Error)
  expect(isRetryableSettlementError(error)).toBe(true)
})

test('a storage adapter that throws a TypeError during settlement fails the group', async () => {
  const f = await setup()
  const first = await f.open()
  const { id } = await first.device.createGroup()
  const group = first.device.group(id)
  if (group == null) throw new Error('Missing group')
  await active(group)
  await first.device.dispose()
  const failure = new TypeError('Invalid cursor')
  f.faults.cursor = failure
  const { device, failed } = await f.open()
  await waitFor(() => expect(failed).toHaveBeenCalledWith({ groupID: id, error: failure }))
  expect(device.failedGroups()).toHaveLength(1)
  f.faults.cursor = null
  await device.retryHubs()
  await waitFor(() => expect(device.failedGroups()).toEqual([]))
})
