import { decodeClientState, restoreGroup, restrictCommitAuthoring } from '@kumiai/mls'

import { decodeAutoRotationCandidate } from '../auto-rotation.js'
import { GroupUnavailableError } from '../persistence-errors.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import { scopedRecoveryEnvironment } from './source-recovery-commands.js'
import type { ReadableGroupState } from './types.js'
import type { RecoveryEnvironment } from './validation.js'

export async function restoreRegistryState(
  record: ReadableGroupState,
  environment: RecoveryEnvironment,
  scope?: SourceCryptoScope,
) {
  const state = decodeClientState(record.state)
  if (state === undefined) throw new GroupUnavailableError({ reason: 'invalid' })
  return restrictCommitAuthoring(
    await restoreGroup({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options:
        scope === undefined
          ? environment.options
          : scopedRecoveryEnvironment(environment, scope).options,
    }),
  )
}

export async function restoreRegistryCandidate(
  bytes: Uint8Array,
  environment: RecoveryEnvironment,
) {
  const candidate = decodeAutoRotationCandidate(bytes)
  const state = decodeClientState(candidate.state)
  if (state === undefined) throw new GroupUnavailableError({ reason: 'invalid' })
  return restrictCommitAuthoring(
    await restoreGroup({
      state,
      credential: candidate.credential,
      ledgerEntries: candidate.ledger,
      options: environment.options,
    }),
  )
}
