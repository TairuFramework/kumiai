import { type CryptoOptions, normalizeDID } from '@kokuin/token'

import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import { LeafBindingError } from './errors.js'
import type { GroupHandle } from './group-handle.js'
import { recordedProjectionFold } from './recorded-fold.js'
import type { DeviceRegistry } from './registry.js'
import type { YieldOptions } from './types.js'

export type IsRemovedManagerParams = ControllerHeadResolutionOptions &
  CryptoOptions &
  YieldOptions & {
    registry: DeviceRegistry
    controller: string
    did: string
  }

export async function assertRetainedManagers({
  group,
  registry = group.registry,
  ...options
}: CryptoOptions &
  YieldOptions & { group: GroupHandle; registry?: DeviceRegistry }): Promise<void> {
  const controller = group.anchor.controller
  if (controller == null) return
  for (const member of group.listMembers())
    if (
      await isRemovedManager({
        registry,
        controller,
        did: member.id,
        crypto: group.crypto,
        ...options,
      })
    )
      throw new LeafBindingError('member-removed')
}

export async function isRemovedManager({
  registry,
  controller,
  did,
  ...options
}: IsRemovedManagerParams): Promise<boolean> {
  controller = normalizeDID(controller)
  did = normalizeDID(did)
  const projection = registry.controllers.get(controller)
  if (
    ![...(projection?.removedMembers.values() ?? [])].some(
      (member) => normalizeDID(member.did) === did,
    )
  )
    return false
  const folded = await recordedProjectionFold({ controller, projection, options, copy: false })
  return (
    !folded?.ok ||
    ![...folded.head.members].some(
      ([add, member]) =>
        member.effective &&
        normalizeDID(member.did) === did &&
        !projection?.removedMembers.has(add),
    )
  )
}
