import { expect, test } from 'vitest'

import { discoveryTopic } from '../src/index.js'

test('discovery topic preserves its known vector', () => {
  expect(discoveryTopic('did:key:alice')).toBe('KaO3MlzT74TUnndOwCvEKwDpOmVFpYNEDxovLfHkHE4')
})
