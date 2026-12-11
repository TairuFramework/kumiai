import { expect, test } from 'vitest'

import { hubProtocol, isVerifiableHubProcedure } from '../src/index.js'

test('verification selects exactly the request procedures', () => {
  for (const [procedure, definition] of Object.entries(hubProtocol)) {
    expect(isVerifiableHubProcedure(procedure), procedure).toBe(definition.type === 'request')
  }
  expect(isVerifiableHubProcedure('unknown')).toBe(false)
  expect(isVerifiableHubProcedure('toString')).toBe(false)
})
