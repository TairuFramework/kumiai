import { normalizeDID } from '@kokuin/token'

import { parseMLSCredentialIdentity } from './credential.js'
import type { ControllerHeadResolutionOptions } from './embedded-resolver.js'
import type { TreeView } from './engine/tree.js'
import { LeafBindingError } from './errors.js'
import type { GroupHandle } from './group-handle.js'
import { HUB_ENTRY_TYPE } from './hub-entry.js'
import type { VerifiedLedgerEntry } from './ledger.js'
import { isManagementDevice } from './manager-authority.js'
import {
  DEVICE_ENTRY_TYPE,
  type DeviceRegistry,
  isDeviceValue,
  isLifecycleDeviceValue,
} from './registry.js'
import type { YieldOptions } from './types.js'

export type AssertHubEntrySignersRetainedParams = YieldOptions &
  ControllerHeadResolutionOptions & {
    group: GroupHandle
    registry: DeviceRegistry
    tree: TreeView
    entries: Array<VerifiedLedgerEntry>
    entryIDs: Array<string>
  }

export async function assertHubEntrySignersRetained({
  group,
  registry,
  tree,
  entries,
  entryIDs,
  ...options
}: AssertHubEntrySignersRetainedParams): Promise<void> {
  const controller = group.anchor.controller
  if (controller == null) return
  const held = new Set(group.ledger.map(({ entryID }) => entryID))
  const signers = new Set(
    entries
      .filter(
        ({ entry }, index) => entry.type === HUB_ENTRY_TYPE && !held.has(entryIDs[index] ?? ''),
      )
      .map(({ issuer }) => normalizeDID(issuer)),
  )
  if (signers.size === 0) return
  const retained = new Set(
    [...tree.leaves()].map(({ identity }) => normalizeDID(parseMLSCredentialIdentity(identity).id)),
  )
  for (const did of signers) {
    const explicitlyRemoved = entries.some(
      ({ entry }) =>
        entry.type === DEVICE_ENTRY_TYPE &&
        isDeviceValue(entry.value) &&
        isLifecycleDeviceValue(entry.value) &&
        (entry.value.op === 'revoke' || entry.value.op === 'reset') &&
        entry.value.effects?.some(
          (effect) => effect.kind === 'remove' && normalizeDID(effect.member.did) === did,
        ),
    )
    if (
      !retained.has(did) ||
      explicitlyRemoved ||
      !(await isManagementDevice({ registry, controller, did, crypto: group.crypto, ...options }))
    )
      throw new LeafBindingError('member-removed')
  }
}
