import { RequestTimeoutError } from '@enkaku/client'
import { ErrorCodes } from '@enkaku/protocol'
import { AuthorizationDeniedError, NodeUnknownError, RateLimitedError } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { isUnansweredLookup } from '../src/unanswered-lookup.js'

const coded = (code: string) => Object.assign(new Error('Request failed'), { code })

test.each([
  ErrorCodes.HANDLER_ERROR,
  ErrorCodes.CONTROLLER_LIMIT,
  ErrorCodes.HANDLER_LIMIT,
  ErrorCodes.TIMEOUT,
  ErrorCodes.REQUEST_ABORTED,
])('a request that ends with %s is unanswered', (code) => {
  expect(isUnansweredLookup(coded(code))).toBe(true)
})

test.each([ErrorCodes.ACCESS_DENIED, 'UNLISTED'])(
  'a request refused with %s is answered',
  (code) => {
    expect(isUnansweredLookup(coded(code))).toBe(false)
  },
)

test('connection errors, timeouts and rate limits are unanswered', () => {
  expect(isUnansweredLookup(new Error('Connection replaced'))).toBe(true)
  expect(isUnansweredLookup(new RequestTimeoutError('hub/v1/chain/info', 1000))).toBe(true)
  expect(isUnansweredLookup(new RateLimitedError())).toBe(true)
})

test('hub refusals, programming errors and non-errors are answered', () => {
  expect(isUnansweredLookup(new NodeUnknownError())).toBe(false)
  expect(isUnansweredLookup(new AuthorizationDeniedError())).toBe(false)
  expect(isUnansweredLookup(new TypeError('Invalid value'))).toBe(false)
  expect(isUnansweredLookup('Connection replaced')).toBe(false)
})
