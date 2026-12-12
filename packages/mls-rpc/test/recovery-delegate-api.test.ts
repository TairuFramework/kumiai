import { expectTypeOf, test } from 'vitest'

import type { GroupMLSParams } from '../src/index.js'

test('the public group factory owns delegate key generation', () => {
  expectTypeOf<Extract<keyof GroupMLSParams, 'recoveryDelegateKey'>>().toEqualTypeOf<never>()
})
