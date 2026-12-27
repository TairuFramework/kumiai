import { normalizeDID } from '@kokuin/token'
import { createGroupMLS, createLedgerEntrySlot, createRegistryGroupCrypto } from '@kumiai/mls-rpc'
import type { GroupProcedureHandlers, ProtocolSurface } from '@kumiai/rpc'
import {
  createGroupPeer,
  type GroupPeer,
  type GroupPeerMLSParams,
  type GroupPeerParams,
  type RecoveryEvent,
} from '@kumiai/rpc'

import type { DeviceGroupCommits } from './commits.js'
import type { CreateDeviceParams, DeviceGroup, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import type { GroupSource } from './group-runtime.js'
import type { ResolvedGroupServices } from './group-services.js'
import { createHostCalls, type HostCalls, trackControllers } from './host-calls.js'
import { acceptsPresenceClock } from './presence-clock.js'
import type { LocalPresence } from './presence-local.js'
import {
  PRESENCE_PROTOCOL,
  parsePresence,
  presenceProtocol,
  presenceProtocols,
} from './presence-protocol.js'
import type { PresenceRecords } from './presence-records.js'
import { watchOutbox } from './proven-state.js'

export type BuildDeviceGroupPeerParams<TScope, Protocols extends DeviceProtocols> = {
  presenceRecords: PresenceRecords
  localPresence: Pick<LocalPresence, 'get'>
  services: ResolvedGroupServices<Protocols>
  onPresenceSurface?(surface: ProtocolSurface<typeof presenceProtocol>): void
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  group: DeviceGroup<Protocols>
  signal: AbortSignal
  controllerCalls?: HostCalls
  commits: DeviceGroupCommits
  source: GroupSource
  isLogClosed?: () => boolean
} & DevicePeerNotices
export type DevicePeerNotices = {
  onAppWindowPruned?: GroupPeerParams<DeviceProtocols>['onAppWindowPruned']
  onStrand?: GroupPeerParams<DeviceProtocols>['onStrand']
  onRecovery?: (event: RecoveryEvent) => void
  onError?: GroupPeerMLSParams['onError']
  onActivated?: GroupPeerMLSParams['onActivated']
  onSecurityNotice?: GroupPeerMLSParams['onSecurityNotice']
  onReconcile?: () => void
  onUnproven?: () => void
  onHubFailure: (error: unknown) => void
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
  const presenceHandlers: GroupProcedureHandlers<typeof presenceProtocol> = {
    'presence/announce': async ({ data, message }) => {
      const value = parsePresence(data)
      const sender = 'iss' in message.payload ? message.payload.iss : undefined
      if (
        value == null ||
        typeof sender !== 'string' ||
        !acceptsPresenceClock({ clock: value.clock, memberDID: sender, now: device.runtime.now() })
      ) {
        device.logger?.debug('Dropped invalid presence announcement')
        return
      }
      await params.presenceRecords.store({
        ...value,
        memberDID: normalizeDID(sender),
        groupID: group.id,
      })
    },
    'presence/query': async ({ param }) => {
      const value = params.localPresence.get()
      try {
        if (param == null || typeof param !== 'object' || !('protocols' in param))
          throw DeviceErrors.create('PRESENCE_INVALID', { message: 'Invalid query' })
        const protocols = presenceProtocols(param.protocols)
        if (
          value != null &&
          (protocols == null ||
            value.profile.capabilities.some((capability) =>
              protocols.includes(capability.protocol),
            ))
        )
          return value
      } catch {}
      throw DeviceErrors.create('PRESENCE_UNAVAILABLE', { message: 'Presence unavailable' })
    },
  }
  const controlled = await access.read((handle) => handle.anchor.controller != null)
  const controllers = controlled
    ? trackControllers({
        controllers: device.controllers,
        calls: params.controllerCalls ?? createHostCalls(),
        signal: params.signal,
      })
    : undefined
  const handlers = device.handlers({ group, signal: params.signal })
  const selectedHandlers = Object.fromEntries(
    Object.keys(params.services.protocols).map((name) => [name, handlers[name]]),
  ) as ReturnType<typeof device.handlers>
  const peer = createGroupPeer({
    ...source,
    crypto,
    localDID: device.identity.id,
    protocols: {
      ...(params.services.protocols as Protocols),
      [PRESENCE_PROTOCOL]: presenceProtocol,
    },
    handlers: {
      ...selectedHandlers,
      [PRESENCE_PROTOCOL]: presenceHandlers,
    },
    controllerSigner: device.controllerSigner,
    runtime: device.runtime,
    mls: createGroupMLS({
      access,
      identity: device.identity,
      entrySlot,
      runtime: device.runtime,
      onControllerChains: access.controllerChains,
      recoveryBinding: controllers?.renew,
      recoveryPolicy: controllers,
    }),
    appOutbox:
      params.onUnproven == null ? ports.appOutbox : watchOutbox(ports.appOutbox, params.onUnproven),
    appOutboxLimit: 1024,
    journal: params.commits.journal,
    recoveryJournal: ports.recoveryJournal,
    anchorStore: ports.anchor,
    appCursorStore: ports.appCursor,
    registrationStore: ports.registration,
    adoptionObligations: ports.adoptionObligations,
    adoptJournalled: params.commits.adoptJournalled,
    ...(params.isLogClosed == null ? {} : { isLogClosed: params.isLogClosed }),
    onAppWindowPruned: params.onAppWindowPruned,
    onStrand: (event) => params.onStrand?.({ ...event, groupID: group.id }),
    onError: params.onError,
    onActivated: params.onActivated,
    onSecurityNotice: params.onSecurityNotice,
    onRecovery: (event) => {
      params.onRecovery?.({ ...event, groupID: group.id })
      if (event.phase === 'succeeded' || event.phase === 'bootstrapped')
        queueMicrotask(() => params.onReconcile?.())
    },
    onSubscribeFailed: ({ error }) => params.onHubFailure(error),
    onReceiveEnded: ({ error }) =>
      params.onHubFailure(
        error ?? DeviceErrors.create('HUB_RECEIVE_ENDED', { message: 'Hub receive lane ended' }),
      ),
    onAppDeliveryStalled: params.onAppDeliveryStalled,
    onAppDeliveryResumed: params.onAppDeliveryResumed,
  })
  params.onPresenceSurface?.(peer.protocol(PRESENCE_PROTOCOL))
  return peer
}
