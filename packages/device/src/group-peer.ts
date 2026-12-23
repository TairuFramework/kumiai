import { createGroupMLS, createLedgerEntrySlot, createRegistryGroupCrypto } from '@kumiai/mls-rpc'
import {
  createGroupPeer,
  type GroupPeer,
  type GroupPeerMLSParams,
  type GroupPeerParams,
} from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import type { CreateDeviceParams, DeviceGroup, DeviceProtocols } from './device-types.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import type { GroupSource } from './group-runtime.js'

export type BuildDeviceGroupPeerParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  group: DeviceGroup<Protocols>
  signal: AbortSignal
  commits: DeviceGroupCommits
  source: GroupSource
} & DevicePeerNotices
export type DevicePeerNotices = {
  onStrand?: GroupPeerParams<DeviceProtocols>['onStrand']
  onRecovery?: GroupPeerParams<DeviceProtocols>['onRecovery']
  onError?: GroupPeerMLSParams['onError']
  onActivated?: GroupPeerMLSParams['onActivated']
  onSecurityNotice?: GroupPeerMLSParams['onSecurityNotice']
  onReconcile?: () => void
  onFailure: (error: unknown) => void
  onAppDeliveryStalled: NonNullable<GroupPeerParams<DeviceProtocols>['onAppDeliveryStalled']>
  onAppDeliveryResumed: NonNullable<GroupPeerParams<DeviceProtocols>['onAppDeliveryResumed']>
}

export async function buildDeviceGroupPeer<TScope, Protocols extends DeviceProtocols>(
  params: BuildDeviceGroupPeerParams<TScope, Protocols>,
): Promise<GroupPeer<Protocols>> {
  const { device, registry, group, source } = params
  const ports = await device.storage.group(device.storage.base, group.id)
  const entrySlot = createLedgerEntrySlot()
  const access = registry.access(group.id, { entrySlot })
  const crypto = createRegistryGroupCrypto({
    registry: registry.registry,
    groupID: group.id,
    initialEpoch: registry.registry.groupEpoch(group.id) ?? 0,
    runtime: device.runtime,
    pending: {
      scope: device.storage.base,
      list: () => ports.pendingFrames.list(),
      complete: (id) => ports.pendingFrames.complete(id),
    },
  })
  const peer = createGroupPeer({
    ...source,
    crypto,
    localDID: device.identity.id,
    protocols: device.protocols,
    handlers: device.handlers({ group, signal: params.signal }),
    controllerSigner: device.controllerSigner,
    runtime: device.runtime,
    mls: createGroupMLS({
      access,
      identity: device.identity,
      entrySlot,
      runtime: device.runtime,
      onControllerChains: access.controllerChains,
    }),
    appOutbox: ports.appOutbox,
    appOutboxLimit: 1024,
    journal: params.commits.journal,
    recoveryJournal: ports.recoveryJournal,
    anchorStore: ports.anchor,
    appCursorStore: ports.appCursor,
    registrationStore: ports.registration,
    adoptionObligations: ports.adoptionObligations,
    adoptJournalled: params.commits.adoptJournalled,
    onStrand: (event) => params.onStrand?.({ ...event, groupID: group.id }),
    onError: params.onError,
    onActivated: params.onActivated,
    onSecurityNotice: params.onSecurityNotice,
    onRecovery: (event) => {
      params.onRecovery?.({ ...event, groupID: group.id })
      if (event.phase === 'succeeded' || event.phase === 'bootstrapped')
        queueMicrotask(() => params.onReconcile?.())
    },
    onSubscribeFailed: ({ error }) => params.onFailure(error),
    onReceiveEnded: ({ error }) => params.onFailure(error ?? new Error('Hub receive lane ended')),
    onAppDeliveryStalled: params.onAppDeliveryStalled,
    onAppDeliveryResumed: params.onAppDeliveryResumed,
  })
  return peer
}
