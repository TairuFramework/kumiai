import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import {
  GroupHandleConflictError,
  GroupStateUncertainError,
  MissingGroupMLSStateError,
} from '../src/registry-types.js'

test.each([
  [new MissingGroupMLSStateError('sample'), 'GROUP_MLS_STATE_MISSING', 'notFound'],
  [new GroupStateUncertainError('sample'), 'GROUP_STATE_UNCERTAIN', 'unavailable'],
  [new GroupHandleConflictError('sample'), 'GROUP_HANDLE_CONFLICT', 'conflict'],
] as const)('%s is internal with reason %s', (error, reason, category) => {
  expect(error).toBeInstanceOf(CodedError)
  expect(error.name).toBe(error.constructor.name)
  expect(error).toMatchObject({ reason, category, namespace: 'KM', data: { reason } })
  expect('cause' in error).toBe(false)
  expect(isPublicError(error)).toBe(false)
})

test('keeps the original cause', () => {
  const cause = new Error('original')
  expect(new MissingGroupMLSStateError('sample', { cause }).cause).toBe(cause)
  expect(new GroupStateUncertainError('sample', { cause }).cause).toBe(cause)
  expect(new GroupHandleConflictError('sample', { cause }).cause).toBe(cause)
})
