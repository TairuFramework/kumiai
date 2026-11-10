import { decodeClientState, restoreGroup, restrictCommitAuthoring } from '@kumiai/mls'

import { decodeAutoRotationCandidate } from '../auto-rotation.js'
import { GroupUnavailableError } from '../persistence-errors.js'
import type { DevicePersistence, GroupTransaction } from '../persistence-types.js'
import { quarantineRestoredGroup } from '../restore-quarantine.js'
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

// Storage authority only. The registry reserves declaration before invoking this service.
export function createRegistryRestore<TTx extends GroupTransaction>(params: {
  persistence: DevicePersistence<TTx>
  signal?: AbortSignal
}): { declare(): Promise<void>; resumeQuarantine(): Promise<void> } {
  const { persistence, signal } = params
  function assertActive(): void {
    if (signal?.aborted) throw signal.reason
  }
  return {
    async declare() {
      const device = await persistence.load()
      if (device.restoreWork !== null) return
      const remainingGroups = [
        ...new Set((await persistence.groups.list()).map((row) => row.groupID)),
      ].sort()
      const id = crypto.randomUUID()
      await persistence.transition(
        { mutationID: id, expectedRevision: device.revision, group: null },
        async (stores) => {
          await stores.restore.save({ id, stage: 'invalidate', remainingGroups })
        },
      )
    },
    async resumeQuarantine() {
      assertActive()
      const device = await persistence.load()
      assertActive()
      if (device.restoreWork === null) return
      const { id, remainingGroups } = device.restoreWork
      // Keep the full invalidate list: package stages cannot complete in this phase.
      for (const groupID of remainingGroups) {
        assertActive()
        await quarantineRestoredGroup({ persistence, workID: id, groupID })
      }
      assertActive()
      throw new GroupUnavailableError({ reason: 'restore-pending' })
    },
  }
}
