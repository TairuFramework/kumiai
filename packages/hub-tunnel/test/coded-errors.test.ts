import { CodedError, isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { DuplicateFrameError, ExpiredFrameError, RetiredFrameError } from '../src/errors.js'

test.each([
  [new ExpiredFrameError('sample'), 'FRAME_EXPIRED', 'invalid'],
  [new DuplicateFrameError('sample'), 'FRAME_DUPLICATE', 'invalid'],
  [new RetiredFrameError('sample'), 'FRAME_RETIRED', 'invalid'],
] as const)('%s is internal with reason %s', (error, reason, category) => {
  expect(error).toBeInstanceOf(CodedError)
  expect(error.name).toBe(error.constructor.name)
  expect(error).toMatchObject({ reason, category, namespace: 'KM', data: { reason } })
  expect('cause' in error).toBe(false)
  expect(isPublicError(error)).toBe(false)
})

test('keeps the original cause', () => {
  const cause = new Error('original')
  expect(new ExpiredFrameError('sample', { cause }).cause).toBe(cause)
  expect(new DuplicateFrameError('sample', { cause }).cause).toBe(cause)
  expect(new RetiredFrameError('sample', { cause }).cause).toBe(cause)
})
