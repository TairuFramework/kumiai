import { isPublicError } from '@sozai/error'
import { expect, test } from 'vitest'

import { HubChainErrors, HubStatementError } from '../src/index.js'

test('chain errors stay internal', () => {
  expect(Object.keys(HubChainErrors.definitions).sort()).toEqual([
    'HUB_STATEMENT_INVALID',
    'LEDGER_ENTRIES_MISSING',
    'RECOVERY_CANDIDATE_REFUSED',
  ])
  const cause = new Error('private')
  const error = new HubStatementError('Invalid hub statement', { cause })
  expect(error.name).toBe('Error')
  expect(error.message).toBe('Invalid hub statement')
  expect(new HubStatementError().message).toBe('')
  expect(error.cause).toBe(cause)
  expect(error.code).toBe('KM02')
  expect(error.reason).toBe('HUB_STATEMENT_INVALID')
  expect(isPublicError(error)).toBe(false)
  const missing = HubChainErrors.create('LEDGER_ENTRIES_MISSING')
  expect(missing.code).toBe('KM06')
  expect(missing.reason).toBe('LEDGER_ENTRIES_MISSING')
  expect(isPublicError(missing)).toBe(false)
  const refused = HubChainErrors.create('RECOVERY_CANDIDATE_REFUSED')
  expect(refused.category).toBe('denied')
  expect(refused.reason).toBe('RECOVERY_CANDIDATE_REFUSED')
  expect(isPublicError(refused)).toBe(false)
})

test('HubStatementError distinguishes an omitted cause from explicit undefined', () => {
  expect(Object.hasOwn(new HubStatementError(), 'cause')).toBe(false)
  const error = new HubStatementError('', { cause: undefined })
  expect(Object.hasOwn(error, 'cause')).toBe(true)
  expect(error.cause).toBeUndefined()
})
