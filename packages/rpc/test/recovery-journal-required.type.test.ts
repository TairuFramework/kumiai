import { expectTypeOf, test } from 'vitest'

import type { GroupPeerMLSParams, GroupPeerParams } from '../src/peer-types.js'
import type { RecoveryJournal } from '../src/recovery-journal.js'

test('MLS peers require a recovery journal', () => {
  expectTypeOf<Pick<GroupPeerMLSParams, 'recoveryJournal'>>().toEqualTypeOf<{
    recoveryJournal: RecoveryJournal
  }>()
})

test('peers without MLS omit the recovery journal', () => {
  type WithoutMLS = Extract<GroupPeerParams<Record<never, never>>, { mls?: undefined }>

  expectTypeOf<WithoutMLS['recoveryJournal']>().toEqualTypeOf<undefined>()
})
