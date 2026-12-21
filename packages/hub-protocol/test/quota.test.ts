import { expect, test } from 'vitest'

import { assertQuotaCharges, MAX_QUOTA_WINDOW_MS } from '../src/quota.js'

const charge = { scope: 's', key: 'k', amount: 1, limit: 1, windowMs: 1000 }

test('accepts valid charges, including a zero limit and the longest window', () => {
  expect(() => assertQuotaCharges([])).not.toThrow()
  expect(() =>
    assertQuotaCharges([{ ...charge, limit: 0, windowMs: MAX_QUOTA_WINDOW_MS }]),
  ).not.toThrow()
  expect(() => assertQuotaCharges([charge, { ...charge, key: 'other' }])).not.toThrow()
  expect(() =>
    assertQuotaCharges([
      { ...charge, scope: 'a', key: 'b:c' },
      { ...charge, scope: 'a:b', key: 'c' },
    ]),
  ).not.toThrow()
})

test.each([
  { amount: 0 },
  { amount: -1 },
  { amount: 1.5 },
  { amount: Number.NaN },
  { limit: -1 },
  { limit: 1.5 },
  { limit: Number.POSITIVE_INFINITY },
  { windowMs: 0 },
  { windowMs: 1.5 },
  { windowMs: MAX_QUOTA_WINDOW_MS + 1 },
])('refuses %o', (override) => {
  expect(() => assertQuotaCharges([{ ...charge, ...override }])).toThrow(TypeError)
})

test('refuses a repeated scope and key', () => {
  expect(() => assertQuotaCharges([charge, { ...charge, amount: 2 }])).toThrow(TypeError)
})
