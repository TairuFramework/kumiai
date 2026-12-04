import { expectTypeOf, test } from 'vitest'

import type { EngineContext, EngineState } from '../src/engine/state.js'

test('engine state and context expose no readable fields', () => {
  expectTypeOf<Extract<keyof EngineState, string | number>>().toEqualTypeOf<never>()
  expectTypeOf<Extract<keyof EngineContext, string | number>>().toEqualTypeOf<never>()
})
