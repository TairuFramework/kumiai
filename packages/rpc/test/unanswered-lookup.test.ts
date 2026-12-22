import { RequestTimeoutError } from '@enkaku/client'
import { AuthorizationDeniedError, NodeUnknownError, RateLimitedError } from '@kumiai/hub-protocol'
import { expect, test } from 'vitest'

import { isUnansweredLookup } from '../src/unanswered-lookup.js'
import { retryCases } from './fixtures/retry-cases.js'

test.each(retryCases)('lookup for %s is unanswered %s', (error, expected) => {
  expect(isUnansweredLookup(error)).toBe(expected)
})
test('unlisted code is answered', () => {
  expect(isUnansweredLookup(Object.assign(new Error('Request failed'), { code: 'UNLISTED' }))).toBe(
    false,
  )
})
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
