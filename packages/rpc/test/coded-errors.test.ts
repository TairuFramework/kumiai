import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { RecoveryRequiredError } from '../src/commit.js'
import { AppFrameStorageError, FrameEpochError } from '../src/crypto.js'
import {
  AppEntryTooLargeError,
  AppOutboxFullError,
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
