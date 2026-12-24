import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { DeviceErrors } from '../src/error-registry.js'
import {
  AnchoredHubChangeError,
  AnchorMismatchError,
  CommitLostError,
  ControllerSignerMissingError,
  DeviceDisposedError,
  GroupForgottenError,
  GroupRecordConflictError,
  HubAddressMissingError,
  HubChainsUnsupportedError,
  HubChangeUnsupportedError,
  HubChangingError,
  HubStoreMismatchError,
  HubUnavailableError,
  NoHubError,
  TunnelClosedError,
  TunnelMemberError,
  TunnelRefusedError,
  TunnelTimeoutError,
  UnknownJoinError,
} from '../src/errors.js'
import { SettlementHookError, settlementHook } from '../src/hook-errors.js'
import { HubIdentityUnverifiedError } from '../src/hub-identity.js'
import { LocalLogChainUnsupportedError } from '../src/local-log-hub.js'

const interrupted = { interrupted: true }
const identityChange = {
  hubURL: 'http://hub.test/',
  knownDID: 'did:key:old',
  answeredDID: 'did:key:new',
}

test.each([
  [new DeviceDisposedError(), 'DEVICE_DISPOSED', 'cancelled'],
  [new AnchorMismatchError('group'), 'ANCHOR_MISMATCH', 'invalid'],
  [new HubStoreMismatchError('group'), 'HUB_STORE_MISMATCH', 'conflict'],
  [new GroupRecordConflictError('group'), 'GROUP_RECORD_CONFLICT', 'conflict'],
  [new AnchoredHubChangeError('group'), 'HUB_CHANGE_ANCHORED', 'unsupported'],
  [new HubChangeUnsupportedError('group'), 'HUB_CHANGE_UNSUPPORTED', 'unsupported'],
  [new HubChangingError('group'), 'HUB_CHANGING', 'unavailable'],
  [new HubChangingError('group', interrupted), 'HUB_CHANGE_INTERRUPTED', 'outcomeUnknown'],
  [new HubUnavailableError('hub'), 'HUB_UNAVAILABLE', 'unavailable'],
  [
    new HubUnavailableError('hub', { outcomeUnknown: true }),
    'COMMIT_OUTCOME_UNKNOWN',
    'outcomeUnknown',
  ],
  [new HubChainsUnsupportedError('hub'), 'HUB_CHAINS_UNSUPPORTED', 'unsupported'],
  [new ControllerSignerMissingError(), 'CONTROLLER_SIGNER_MISSING', 'invalid'],
  [new CommitLostError('group'), 'COMMIT_LOST', 'conflict'],
  [new NoHubError(), 'HUB_REQUIRED', 'unsupported'],
  [new UnknownJoinError(), 'JOIN_REQUEST_UNKNOWN', 'notFound'],
  [new GroupForgottenError(), 'GROUP_FORGOTTEN', 'notFound'],
  [new GroupForgottenError(interrupted), 'GROUP_FORGET_INTERRUPTED', 'cancelled'],
  [new HubAddressMissingError('hub'), 'HUB_ADDRESS_MISSING', 'notFound'],
  [new HubIdentityUnverifiedError(identityChange), 'HUB_IDENTITY_UNVERIFIED', 'invalid'],
  [new LocalLogChainUnsupportedError(), 'LOCAL_LOG_CHAIN_UNSUPPORTED', 'unsupported'],
  [new SettlementHookError('hook'), 'SETTLEMENT_HOOK_FAILED', 'internal'],
  [new TunnelTimeoutError('did'), 'TUNNEL_TIMEOUT', 'unavailable'],
  [new TunnelMemberError('did'), 'MEMBER_UNKNOWN', 'notFound'],
] as const)('%s keeps its class name and carries %s', (error, reason, category) => {
  expect(error).toBeInstanceOf(CodedError)
  expect(error.name).toBe(error.constructor.name)
  expect(error).toMatchObject({ reason, category, namespace: 'KM' })
  expect('cause' in error).toBe(false)
  expect(isPublicError(error)).toBe(false)
})

test.each([
  [new TunnelRefusedError('refused'), 'refused', 'TUNNEL_REFUSED', 'denied'],
  [new TunnelRefusedError('busy'), 'busy', 'TUNNEL_BUSY', 'limited'],
  [new TunnelRefusedError('unsupported'), 'unsupported', 'TUNNEL_UNSUPPORTED', 'unsupported'],
  [new TunnelClosedError('ended'), 'ended', 'TUNNEL_ENDED', 'cancelled'],
  [new TunnelClosedError('stopped'), 'stopped', 'TUNNEL_STOPPED', 'cancelled'],
  [new TunnelClosedError('refused'), 'refused', 'TUNNEL_ACCESS_REVOKED', 'denied'],
  [new TunnelClosedError('removed'), 'removed', 'TUNNEL_PEER_REMOVED', 'conflict'],
  [new TunnelClosedError('lapsed'), 'lapsed', 'TUNNEL_PEER_LAPSED', 'denied'],
  [new TunnelClosedError('peer'), 'peer', 'TUNNEL_PEER_FAILED', 'outcomeUnknown'],
  [new TunnelClosedError('idle'), 'idle', 'TUNNEL_IDLE', 'outcomeUnknown'],
  [new TunnelClosedError('expired'), 'expired', 'TUNNEL_EXPIRED', 'outcomeUnknown'],
  [new TunnelClosedError('missing'), 'missing', 'TUNNEL_FRAME_MISSING', 'outcomeUnknown'],
  [new TunnelClosedError('invalid'), 'invalid', 'TUNNEL_FRAME_INVALID', 'outcomeUnknown'],
  [new TunnelClosedError('overflow'), 'overflow', 'TUNNEL_OVERFLOW', 'outcomeUnknown'],
  [new TunnelClosedError('hub'), 'hub', 'TUNNEL_HUB_LOST', 'outcomeUnknown'],
] as const)('%s has the detail %s and carries %s', (error, detail, reason, category) => {
  expect(error).toBeInstanceOf(CodedError)
  expect(error.name).toBe(error.constructor.name)
  expect(error).toMatchObject({ detail, reason, category, namespace: 'KM', data: { detail } })
  expect('cause' in error).toBe(false)
  expect(isPublicError(error)).toBe(false)
})

test('a failed settlement hook hides the code of the host error and keeps it as the cause', async () => {
  const cause = DeviceErrors.create('GROUP_RECORD_CONFLICT', { message: 'host refused' })
  const failure = await settlementHook(async () => {
    throw cause
  }).catch((error: unknown) => error)
  expect(failure).toMatchObject({ message: 'host refused', cause })
  expect(DeviceErrors.is(failure, 'SETTLEMENT_HOOK_FAILED')).toBe(true)
  expect(DeviceErrors.is(failure, 'GROUP_RECORD_CONFLICT')).toBe(false)
})
