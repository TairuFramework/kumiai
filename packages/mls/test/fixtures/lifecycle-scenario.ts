import type { ControllerLog } from '@kokuin/controller'
import { normalizeDID, type OwnIdentity } from '@kokuin/token'

import type { GroupHandle } from '../../src/group-handle.js'
import { ledgerEntryDigest, signLedgerEntry, verifyLedgerEntry } from '../../src/ledger.js'
import { DEVICE_ENTRY_TYPE, type DeviceRegistry } from '../../src/registry.js'
import { createClientPolicyContext } from './client-policy.js'
import { constructFromEngine, engineContext, engineState } from './engine.js'

export function registryScenario({
  registry,
  controller,
  timeFloor,
  recordedLog,
}: {
  registry: DeviceRegistry
  controller: string
  timeFloor?: number
  recordedLog?: ControllerLog
}): DeviceRegistry {
  const detached = structuredClone(registry)
  const did = normalizeDID(controller)
  const projection = detached.controllers.get(did)
  if (projection == null) throw new Error('Missing projection')
  const controllers = new Map(detached.controllers)
  controllers.set(did, {
    ...projection,
    ...(timeFloor == null ? {} : { timeFloor }),
    ...(recordedLog == null ? {} : { recordedLog: structuredClone(recordedLog) }),
  })
  return { ...detached, controllers }
}

/** Construct a checkpoint with a recorded clock, without altering the source handle. */
export async function groupAtFloor({
  group,
  identity,
  timeFloor,
}: {
  group: GroupHandle
  identity: OwnIdentity
  timeFloor: number
}): Promise<GroupHandle> {
  const controller = group.anchor.controller
  if (controller == null) throw new Error('Missing controller')
  const token = await signLedgerEntry({
    identity,
    entry: {
      type: DEVICE_ENTRY_TYPE,
      groupID: group.groupID,
      subject: controller,
      value: { op: 'clock', time: timeFloor },
    },
  })
  const verified = await verifyLedgerEntry({ token })
  if (verified == null) throw new Error('Invalid clock entry')
  const clientConfig = engineContext(group).clientConfig
  if (clientConfig == null) throw new Error('Missing client config')
  return constructFromEngine({
    state: structuredClone(engineState(group)),
    credential: structuredClone(group.credential),
    context: await createClientPolicyContext({
      options: { crypto: group.crypto },
      clientConfig,
    }),
    ledger: [
      ...structuredClone(group.ledger),
      { token, verified, entryID: ledgerEntryDigest(token) },
    ],
    crypto: group.crypto,
  })
}

export function freezeRegistry(registry: DeviceRegistry): void {
  for (const projection of registry.controllers.values()) {
    if (projection.recordedLog != null) {
      Object.freeze(projection.recordedLog.chain)
      Object.freeze(projection.recordedLog.events)
      Object.freeze(projection.recordedLog)
    }
    Object.freeze(projection)
  }
}
