import { expectTypeOf, test } from 'vitest'

import type {
  CandidateAuthority,
  GroupMLSParams,
  RecoveryPolicy,
  RecoverySigner,
} from '../src/index.js'

type Scope = { transaction: number }
type OtherScope = { session: string }

test('the policy and the access have the same scope', () => {
  expectTypeOf<RecoveryPolicy<Scope>>().not.toExtend<RecoveryPolicy<OtherScope>>()
  expectTypeOf<GroupMLSParams<Scope>>().not.toExtend<GroupMLSParams<OtherScope>>()
  expectTypeOf<NonNullable<GroupMLSParams<Scope>['recoveryPolicy']>>().toEqualTypeOf<
    RecoveryPolicy<Scope>
  >()
})

test('an authority accepts method syntax', () => {
  const authority: CandidateAuthority<Scope> = {
    async isSignerAllowed(_signer: RecoverySigner) {
      return true
    },
    async assertCurrent(_tx: Scope, _signers: Array<RecoverySigner>) {},
  }
  expectTypeOf(authority).toEqualTypeOf<CandidateAuthority<Scope>>()
})
