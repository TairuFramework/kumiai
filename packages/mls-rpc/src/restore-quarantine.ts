import { deviceEntryCapability } from './device-entry-capability.js'
import { GroupStateConflictError } from './persistence-errors.js'
import type { DevicePersistence, GroupTransaction } from './persistence-types.js'

export function quarantineRestoredGroup<TTx extends GroupTransaction>(params: {
  persistence: DevicePersistence<TTx>
  workID: string
  groupID: string
}): Promise<void> {
  const capability = deviceEntryCapability(params.persistence)
  if (capability === null)
    throw new GroupStateConflictError('Restore quarantine requires registered device authority')
  capability.assertRoot()
  return capability.quarantineRestoredGroup({ workID: params.workID, groupID: params.groupID })
}
