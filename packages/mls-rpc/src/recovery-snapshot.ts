import { normalizeDID } from '@kokuin/token'
import {
  type DeviceRegistry,
  type GroupHandle,
  type GroupMember,
  readGroupAnchor,
} from '@kumiai/mls'

import type { ControlSnapshot } from './registry-types.js'

export type RecoverySnapshot = ControlSnapshot & {
  groupID: string
  epoch: number
  members: Array<GroupMember>
  registry: DeviceRegistry
}

export function controlSnapshotOf(handle: GroupHandle): ControlSnapshot {
  const members = handle.listMembers()
  return {
    anchor: readGroupAnchor(handle),
    capabilityTokens: new Map(handle.capabilityTokens),
    bindings: new Map(
      members.flatMap((member) => {
        const did = normalizeDID(member.id)
        const binding = handle.bindingOfDID(did)
        return binding == null ? [] : [[did, binding] as const]
      }),
    ),
    revokedDIDs: new Set(handle.revokedDevices().map(({ device }) => normalizeDID(device))),
    terminalRevokedDIDs: new Set(
      [...handle.registry.devices]
        .filter(
          ([, record]) =>
            record.status === 'revoked' &&
            (record.reason !== 'reset' || record.cascadedFrom != null),
        )
        .map(([device]) => normalizeDID(device)),
    ),
    roster: { roles: new Map(handle.roster.roles) },
    hub: handle.hub,
    ledger: handle.ledger.slice(),
    memberLongForms: new Map(members.map((member) => [normalizeDID(member.id), member.longForm])),
  }
}

export function recoverySnapshotOf(handle: GroupHandle): RecoverySnapshot {
  return structuredClone({
    ...controlSnapshotOf(handle),
    groupID: handle.groupID,
    epoch: Number(handle.epoch),
    members: handle.listMembers(),
    registry: handle.registry,
  })
}
