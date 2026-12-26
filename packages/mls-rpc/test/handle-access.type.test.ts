import { expectTypeOf, test } from 'vitest'

import type {
  createRegistryHandleAccess,
  GroupStatePrecondition,
  HandleAccess,
  RegistryHandleAccessParams,
  simpleHandleAccess,
  TransactionalHandleAccess,
} from '../src/index.js'

type Scope = { transaction: number }
type OtherScope = { session: string }
type RegistryAccess = ReturnType<typeof createRegistryHandleAccess<Scope>>
type SimpleAccess = ReturnType<typeof simpleHandleAccess>

test('a scoped access fits a plain access', () => {
  expectTypeOf<TransactionalHandleAccess<Scope>>().toExtend<HandleAccess>()
  expectTypeOf<HandleAccess<Scope>>().toExtend<HandleAccess>()
})

test('the registry access carries preconditions of its own scope', () => {
  expectTypeOf<Parameters<typeof createRegistryHandleAccess<Scope>>>().toEqualTypeOf<
    [RegistryHandleAccessParams<Scope>]
  >()
  expectTypeOf<RegistryAccess>().toEqualTypeOf<TransactionalHandleAccess<Scope>>()
  expectTypeOf<Parameters<RegistryAccess['withPrecondition']>[1]>().toEqualTypeOf<
    GroupStatePrecondition<Scope>
  >()
  expectTypeOf<RegistryAccess>().not.toExtend<TransactionalHandleAccess<OtherScope>>()
})

test('an access without a scope does not fit where one is needed', () => {
  expectTypeOf<HandleAccess>().not.toExtend<TransactionalHandleAccess<Scope>>()
  expectTypeOf<SimpleAccess>().not.toExtend<TransactionalHandleAccess<Scope>>()
  expectTypeOf<HandleAccess>().not.toExtend<HandleAccess<Scope>>()
})
