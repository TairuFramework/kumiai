import { expect, test } from 'vitest'

import { discoveryTopic } from '../src/index.js'

test('discovery topic preserves its known vector', () => {
  expect(discoveryTopic('did:key:alice')).toBe('KaO3MlzT74TUnndOwCvEKwDpOmVFpYNEDxovLfHkHE4')
})

test('discoveryTopic is a stable, secretless function of the DID', () => {
  const t = discoveryTopic('did:key:zABC')
  expect(t).toBe(discoveryTopic('did:key:zABC'))
  expect(t).not.toBe(discoveryTopic('did:key:zXYZ'))
  expect(typeof t).toBe('string')
  expect(t.length).toBeGreaterThan(0)
})

test('discoveryTopic rejects a lone-surrogate DID but accepts a NUL', () => {
  expect(() => discoveryTopic('did:key:z\uD800')).toThrow(/memberDID/)
  const t = discoveryTopic('did:key:z\0x')
  expect(typeof t).toBe('string')
  expect(t).not.toBe(discoveryTopic('did:key:zx'))
})
