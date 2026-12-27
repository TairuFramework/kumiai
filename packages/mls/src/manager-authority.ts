import { normalizeDID } from '@kokuin/token'

import { recordedProjectionFold } from './recorded-fold.js'
import { type IsRemovedManagerParams, isRemovedManager } from './removed-manager.js'

export type IsManagementDeviceParams = IsRemovedManagerParams

export async function isManagementDevice({
  registry,
  controller,
  did,
  ...options
}: IsManagementDeviceParams): Promise<boolean> {
  controller = normalizeDID(controller)
  did = normalizeDID(did)
  const projection = registry.controllers.get(controller)
  const folded = await recordedProjectionFold({ controller, projection, options, copy: false })
  return (
    folded?.ok === true &&
    [...folded.head.members].some(
      ([add, member]) =>
        member.effective &&
        normalizeDID(member.did) === did &&
        !projection?.removedMembers.has(add),
    ) &&
    !(await isRemovedManager({ registry, controller, did, ...options }))
  )
}
