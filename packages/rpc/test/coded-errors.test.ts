import { RequestTimeoutError, ServerAuthenticationError } from '@enkaku/client'
import { HubClientErrors } from '@kumiai/hub-client'
import { HubErrors } from '@kumiai/hub-protocol'
import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { CommitDeadlineError, RecoveryRequiredError } from '../src/commit.js'
import { AppFrameStorageError, FrameEpochError } from '../src/crypto.js'
import {
  AppEntryTooLargeError,
  AppOutboxFullError,
  HubActivationError,
  LogClosedError,
  SendNotAdmissibleError,
} from '../src/errors.js'
import { FrameTooLargeError } from '../src/frame-size.js'
import { MalformedCommitCompanionError } from '../src/ledger-entries.js'

test.each([
  [new AppOutboxFullError('sample'), 'APP_OUTBOX_FULL', 'limited'],
  [new AppEntryTooLargeError('sample'), 'APP_ENTRY_TOO_LARGE', 'invalid'],
  [new FrameTooLargeError({ rawBytes: 1 }), 'FRAME_TOO_LARGE', 'invalid'],
  [new SendNotAdmissibleError('lapsed'), 'SEND_NOT_ADMISSIBLE', 'denied'],
  [new MalformedCommitCompanionError('sample'), 'COMMIT_COMPANION_MALFORMED', 'invalid'],
  [new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 }), 'FRAME_EPOCH_MISMATCH', 'conflict'],
  [new AppFrameStorageError('sample'), 'APP_FRAME_STORAGE_FAILED', 'unavailable'],
  [new RecoveryRequiredError('sample'), 'RECOVERY_REQUIRED', 'conflict'],
  [new LogClosedError('sample'), 'LOG_CLOSED', 'conflict'],
  [new CommitDeadlineError('sample'), 'COMMIT_DEADLINE', 'unavailable'],
] as const)('%s is internal with reason %s', (error, reason, category) => {
  expect(error).toBeInstanceOf(CodedError)
  expect(error.name).toBe(error.constructor.name)
  expect(error).toMatchObject({ reason, category, namespace: 'KM', data: { reason } })
  expect('cause' in error).toBe(false)
  expect(isPublicError(error)).toBe(false)
})

test('keeps the original cause', () => {
  const cause = new Error('original')
  expect(new AppOutboxFullError('sample', { cause }).cause).toBe(cause)
  expect(new AppEntryTooLargeError('sample', { cause }).cause).toBe(cause)
  expect(new FrameTooLargeError({ rawBytes: 1 }, { cause }).cause).toBe(cause)
  expect(new SendNotAdmissibleError('lapsed', { cause }).cause).toBe(cause)
  expect(new MalformedCommitCompanionError('sample', { cause }).cause).toBe(cause)
  expect(new FrameEpochError({ frameEpoch: 2, handleEpoch: 1 }, { cause }).cause).toBe(cause)
  expect(new AppFrameStorageError('sample', { cause }).cause).toBe(cause)
  expect(new RecoveryRequiredError('sample', { cause }).cause).toBe(cause)
  expect(new LogClosedError('sample', { cause }).cause).toBe(cause)
})

test.each([
  [false, 'HUB_ACTIVATION_FAILED', 'internal'],
  [true, 'HUB_ACTIVATION_INTERRUPTED', 'conflict'],
] as const)(
  'a hub activation error keeps its phase, cause and text (interrupted: %s)',
  (interrupted, reason, category) => {
    const cause = new Error('original')
    const error = new HubActivationError({ phase: 'proof', cause, interrupted })
    expect(error).toMatchObject({
      name: 'HubActivationError',
      message: 'Hub activation failed during proof: Error: original',
      phase: 'proof',
      reason,
      category,
      cause,
    })
    expect(isPublicError(error)).toBe(false)
  },
)

test.each([
  ['an interrupted request', HubClientErrors.create('HUB_REQUEST_INTERRUPTED'), 'UNKNOWN'],
  ['a request timeout', new RequestTimeoutError('register', 1), 'UNKNOWN'],
  [
    'an unauthenticated reply',
    new ServerAuthenticationError({ reason: 'REPLY_IDENTITY_MISMATCH' }),
    'UNKNOWN',
  ],
  ['a request that was not sent', HubClientErrors.create('HUB_CONNECTION_REPLACED'), 'UNAVAILABLE'],
  ['a refused statement', HubErrors.create('INVALID_STATEMENT'), 'FAILED'],
  ['a local failure', 'missing', 'FAILED'],
  ['a failed local store', new Error('disk full'), 'FAILED'],
] as const)(
  'a hub activation error after %s takes its outcome from the cause',
  (_name, cause, outcome) => {
    const expected = {
      UNKNOWN: { reason: 'HUB_ACTIVATION_OUTCOME_UNKNOWN', category: 'outcomeUnknown' },
      UNAVAILABLE: { reason: 'HUB_ACTIVATION_UNAVAILABLE', category: 'unavailable' },
      FAILED: { reason: 'HUB_ACTIVATION_FAILED', category: 'internal' },
    }[outcome]
    expect(new HubActivationError({ phase: 'registration', cause })).toMatchObject({
      ...expected,
      cause,
      phase: 'registration',
    })
    expect(
      new HubActivationError({ phase: 'registration', cause, interrupted: true }),
    ).toMatchObject({ reason: 'HUB_ACTIVATION_INTERRUPTED', category: 'conflict' })
  },
)
