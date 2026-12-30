import { isRatchetWindowExceeded } from '@kumiai/mls'
import type { DecryptFailure } from '@kumiai/mls-rpc'
import { type AppDeliveryStalled, PeerErrors, type ProtocolSurface } from '@kumiai/rpc'
import { raceSignal } from '@sozai/async'
import type { Scheduler } from '@sozai/runtime'

import { createGroupCatchUp } from './catch-up.js'
import { decodeCommitRecord } from './commit-record.js'
import { createDeviceGroupCommits, type DeviceGroupCommits } from './commits.js'
import { isControlled, isCreatorManaged } from './creator-managed.js'
import type {
  CreateDeviceParams,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
  GroupHealth,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { GroupRecordConflictError, NoHubError } from './errors.js'
import { createDeviceGroupView } from './group.js'
import { createGroupPresence } from './group-members.js'
import { buildDeviceGroupPeer } from './group-peer.js'
import { createGroupPresenceProjection } from './group-presence.js'
import type { DeviceGroupRegistry, SavedHubChange } from './group-registry.js'
import {
  createGroupRuntime,
  type GroupRuntime,
  type GroupRuntimeFailure,
  type GroupRuntimeStatus,
} from './group-runtime.js'
import { type ResolvedGroupServices, resolveGroupServices } from './group-services.js'
import { equalHealth, groupHealth } from './health.js'
import { createHostCalls, type HostCalls } from './host-calls.js'
import type { DeviceHubConnections } from './hub-connections.js'
import type { HubMover } from './hub-move.js'
import { closesLog } from './hub-move-record.js'
import type { RestartGroup } from './hub-switch.js'
import { createLocalLogHub } from './local-log-hub.js'
import { createOfflineLogHub } from './offline-hub.js'
import { createDevicePresence } from './presence.js'
import type { LocalPresence } from './presence-local.js'
import { PRESENCE_PROTOCOL, type presenceProtocol } from './presence-protocol.js'
import type { PresenceRecords } from './presence-records.js'
import type { GroupRecord } from './records.js'
import { createDeviceRecovery, type RecoveryReason } from './recovery.js'
import { asRefusal } from './refusal.js'
import { isRetryableSettlementError } from './settlement-retry.js'
import type { TaskScope } from './tasks.js'
import type { DeviceTunnelSlots } from './tunnel-limits.js'
import { createGroupTunnels } from './tunnels.js'

export type GroupLoaderParams<TScope, Protocols extends DeviceProtocols> = {
  presenceRecords: PresenceRecords
  localPresence: LocalPresence
  params: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  hubs: DeviceHubConnections
  work: TaskScope
  scheduler: Scheduler
  emit<Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]): void
  start: (groupID: string, runtime: GroupRuntime<Protocols>) => Promise<void>
  fail: (failure: GroupRuntimeFailure<Protocols>) => Promise<void>
  interrupt: (failure: GroupRuntimeFailure<Protocols>) => Promise<void>
  runtimes: Map<string, GroupRuntime<Protocols>>
  views: Map<string, DeviceGroup<Protocols>>
  restarts: Map<string, RestartGroup>
  failures: Map<string, unknown>
  commits: Map<string, DeviceGroupCommits>
  mover: HubMover
  tunnelSlots: DeviceTunnelSlots
  controllerCalls?: HostCalls
  isHookRunning?(): boolean
  forget?(groupID: string): Promise<void>
  setHub?(groupID: string, hub: string): Promise<void>
}
type HubLocation = Pick<GroupRecord, 'membership'> & {
  hubURL: string | null
  hubStoreID: string | null
}
const locationOf = ({ membership, designatedHubURL, source }: GroupRecord): HubLocation => ({
  membership,
  hubURL: designatedHubURL,
  hubStoreID: source?.hubStoreID ?? null,
})

export function createDeviceGroupLoader<TScope, Protocols extends DeviceProtocols>({
  params,
  presenceRecords,
  localPresence,
  registry,
  hubs,
  mover,
  tunnelSlots,
  work,
  scheduler,
  emit,
  start,
  fail,
  interrupt,
  runtimes,
  views,
  restarts,
  failures,
  commits: groupCommits,
  isHookRunning = () => false,
  controllerCalls = createHostCalls(),
  forget,
  setHub,
}: GroupLoaderParams<TScope, Protocols>) {
  const { storage } = params
  const records = new Map<string, GroupRecord>()
  const locations = new Map<string, HubLocation>()
  const notifications = new Map<string, () => void>()
  const change = (record: GroupRecord, changes: Partial<GroupRecord>) => {
    Object.assign(record, changes)
    const reported = locations.get(record.groupID)
    if (
      reported?.hubStoreID === null &&
      reported.hubURL === record.designatedHubURL &&
      reported.membership === record.membership
    )
      reported.hubStoreID = record.source?.hubStoreID ?? null
    if (records.get(record.groupID) !== record) return
    const { groupID, status, designatedHubURL, hubChange } = record
    const urls = status === 'active' ? [designatedHubURL, hubChange?.hubURL] : []
    hubs.setUses(
      groupID,
      urls.filter((url) => url != null),
    )
  }
  const reportHub = (record: GroupRecord) => {
    const { groupID, status } = record
    const reported = locations.get(groupID)
    if (status !== 'active' || reported == null || records.get(groupID) !== record) return
    if (runtimes.get(groupID)?.status().stopped === true) {
      mover.settled(record)
      return
    }
    const current = locationOf(record)
    locations.set(groupID, current)
    const moved =
      current.hubURL !== reported.hubURL ||
      (current.membership === reported.membership &&
        reported.hubStoreID != null &&
        current.hubStoreID != null &&
        current.hubStoreID !== reported.hubStoreID)
    if (moved && current.hubURL != null)
      emit('hubChanged', { groupID, previousURL: reported.hubURL, hubURL: current.hubURL })
    mover.settled(record)
  }
  const refresh = (record: GroupRecord, latest: GroupRecord) => {
    if (latest.revision >= record.revision) change(record, latest)
  }
  const load = async (record: GroupRecord, background = true) => {
    work.signal.throwIfAborted()
    records.set(record.groupID, record)
    locations.set(record.groupID, locationOf(record))
    change(record, {})
    let selection: ResolvedGroupServices<Protocols> | undefined
    let services!: () => ResolvedGroupServices<Protocols>
    const creatorManaged = isCreatorManaged(record)
    const commits = createDeviceGroupCommits({
      device: params,
      registry,
      groupID: record.groupID,
      creatorManaged,
      controlled: isControlled(record),
      isLogClosed: (): boolean => runtime.status().closed,
      isRecovering: (): boolean => runtime.recovery?.state().recovery === 'running',
    })
    commits.events.on('settlementNeeded', (options) => runtime.reconcile(options))
    commits.events.on('proofChecked', ({ state }) => {
      if (state === 'current') runtime.recovery?.caughtUp()
      else if (state === 'stranded') load.report(record.groupID, 'unproven')
    })
    let presenceSurface: ProtocolSurface<typeof presenceProtocol> | undefined
    const membership = { acceptedAt: params.runtime.monotonicNow() }
    let lifetime = new AbortController()
    let hubStatus: GroupHealth['hub'] = record.designatedHubURL == null ? 'none' : 'connecting'
    let provedEpoch: number | undefined
    let refused = false
    let lastHealth: GroupHealth | undefined
    let notify = () => {}
    let activating = () => false
    const stalled = new Map<string, AppDeliveryStalled>()
    const buildRuntime = async () => {
      let selected: ResolvedGroupServices<Protocols> | undefined
      let selectionError: unknown
      try {
        const { anchor } = await registry.snapshot(record.groupID)
        work.signal.throwIfAborted()
        if (anchor == null)
          throw DeviceErrors.create('GROUP_SNAPSHOT_MISSING', { message: 'Group anchor missing' })
        selected = resolveGroupServices({
          groupID: record.groupID,
          anchor,
          protocols: params.protocols,
          tunnels: params.tunnels ?? {},
          servicesFor: params.servicesFor,
        })
      } catch (error) {
        selectionError = error
      }
      work.signal.throwIfAborted()
      selection = selected
      services = () => {
        if (selected == null) throw selectionError
        return selected
      }
      let projectedPresence: Pick<LocalPresence, 'get'> = { get: () => null }
      let preparing: Promise<void> | undefined
      const preparePresence = (): Promise<void> => {
        preparing ??= work
          .run(async () => {
            const announced = await presenceRecords.announced(record.groupID)
            work.signal.throwIfAborted()
            projectedPresence = await createGroupPresenceProjection({
              local: localPresence,
              announced,
              services: services(),
            })
          })
          .catch((error) => {
            preparing = undefined
            throw error
          })
        return preparing
      }
      provedEpoch = undefined
      refused = false
      hubStatus = record.designatedHubURL == null ? 'none' : 'connecting'
      let closed = false
      const isLogClosed = () => {
        closed ||= closesLog(record)
        return closed
      }
      const hubFailed = (error: unknown) => {
        void interrupt({ groupID: record.groupID, runtime: created, error }).catch((error) =>
          params.logger?.warn('Group failure handling failed', { error }),
        )
      }
      const created: GroupRuntime<Protocols> = createGroupRuntime<Protocols>({
        scheduler,
        groupID: record.groupID,
        hubURL: record.designatedHubURL ?? undefined,
        logger: params.logger,
        isLogClosed,
        onChange: () => {
          if (created.status().stopped) lifetime.abort()
          if (created.status().settled) {
            created.presence?.settled()
            created.tunnels?.settled()
          }
          notify()
        },
        source: async (signal) => {
          await registry.retryReload(record.groupID)
          await registry.snapshot(record.groupID)
          const selected = services()
          if (!selected.filterPresence) projectedPresence = localPresence
          void preparePresence().catch(() => {})
          load.prunePresence(record.groupID)
          await commits.journal.get()
          for (const receipt of record.receipts) decodeCommitRecord(receipt.journal)
          const deviceStore = await storage.device(storage.base)
          const latest = await deviceStore.groups.get(record.groupID)
          if (latest == null)
            throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
          refresh(record, latest)
          if (
            record.designatedHubURL != null &&
            isLogClosed() &&
            record.hubChange?.readOwed !== true
          ) {
            if (record.source == null)
              throw DeviceErrors.create('LOG_SOURCE_MISSING', {
                message: 'Group has no log source',
              })
            const { logSource, hubStoreID } = record.source
            return {
              hub: createOfflineLogHub({
                hubURL: record.designatedHubURL,
                hubStoreID: hubStoreID ?? undefined,
              }),
              logSource,
              hubStoreID: hubStoreID ?? undefined,
            }
          }
          if (record.designatedHubURL != null) {
            const hubURL = record.designatedHubURL
            const hub = await hubs.acquire({
              user: created,
              hubURL,
              hint: record.hubServerDIDHint,
              hubStoreID: record.source?.hubStoreID ?? record.hubStoreID ?? undefined,
              signal,
            })
            hubStatus = hub.connected ? 'connected' : 'connecting'
            if (hub.connected) created.presence?.connected()
            notify()
            const stopStatus = hub.events?.on('status', (status) => {
              if (signal.aborted) return
              hubStatus =
                status.type === 'connected'
                  ? 'connected'
                  : status.type === 'disconnected'
                    ? 'unavailable'
                    : status.type === 'reconnecting'
                      ? 'connecting'
                      : hubStatus
              notify()
              if (status.type === 'connected') {
                created.presence?.connected()
                created.reconcile()
              }
            })
            signal.addEventListener('abort', () => stopStatus?.(), { once: true })
            if (signal.aborted) stopStatus?.()
            if (record.source != null)
              return {
                hub,
                logSource: record.source.logSource,
                hubStoreID: record.source.hubStoreID ?? undefined,
              }
            const source = await hubs.source({ hubURL, lease: hub, signal })
            signal.throwIfAborted()
            await hubs.confirm(hubURL)
            const savedSource = await storage.withTransaction(storage.base, async (tx) => {
              const records = (await storage.device(tx)).groups
              const current = await records.get(record.groupID)
              if (current == null)
                throw DeviceErrors.create('GROUP_RECORD_MISSING', {
                  message: 'Group record missing',
                })
              if (current.source == null && !(await records.replace({ ...current, source })))
                throw new GroupRecordConflictError(record.groupID)
              storage.onCommit(tx, () =>
                refresh(record, { ...current, source: current.source ?? source }),
              )
              return current.source ?? source
            })
            return {
              hub,
              logSource: savedSource.logSource,
              hubStoreID: savedSource.hubStoreID ?? undefined,
            }
          }
          if (record.source == null)
            throw DeviceErrors.create('LOG_SOURCE_MISSING', {
              message: 'Local group has no log source',
            })
          const ports = await storage.group(storage.base, record.groupID)
          return {
            hub: createLocalLogHub({ store: ports.localLog, logger: params.logger }),
            logSource: record.source.logSource,
          }
        },
        stopped: async () => {
          hubs.setUses(created, [])
          await commits.drained()
          const deviceStore = await storage.device(storage.base)
          const current = await deviceStore.groups.get(record.groupID)
          if (current?.status === 'removed') await commits.settle()
        },
        retry: isRetryableSettlementError,
        onFailure: (error) => {
          void fail({ groupID: record.groupID, runtime: created, error })
        },
        settle: async (peer, signal) => {
          if (isLogClosed()) return
          try {
            if (record.designatedHubURL != null) {
              const hubURL = record.designatedHubURL
              const hub = await hubs.acquire({
                user: created,
                hubURL,
                hint: record.hubServerDIDHint,
                hubStoreID: record.source?.hubStoreID ?? undefined,
                signal,
              })
              await hubs.source({ hubURL, lease: hub, signal })
              await hubs.confirm(hubURL)
            }
            await commits.replay(peer)
            signal.throwIfAborted()
            if (creatorManaged || commits.isDoubted()) return notify()
            const ports = await storage.group(storage.base, record.groupID)
            const cursor = await ports.appOutbox.getCommitCursor()
            signal.throwIfAborted()
            if (
              cursor != null &&
              cursor.stranded !== true &&
              cursor.epoch === registry.registry.groupEpoch(record.groupID)
            )
              created.recovery?.caughtUp()
          } catch (error) {
            if (signal.aborted || !isLogClosed()) throw error
            params.logger?.warn('Group settlement waits for the new hub', {
              groupID: record.groupID,
              error,
            })
          }
          notify()
        },
        build: (source, signal) =>
          buildDeviceGroupPeer({
            device: params,
            controllerCalls,
            presenceRecords,
            readPresence: async () => {
              if (services().filterPresence) await preparePresence()
              return projectedPresence.get()
            },
            services: services(),
            onPresenceSurface: (surface) => {
              presenceSurface = surface
            },
            onAppWindowPruned: (event) => {
              if (event.protocol === PRESENCE_PROTOCOL) created.presence?.trigger()
            },
            commits,
            registry,
            group: view,
            source,
            signal,
            onError: ({ error }) => {
              if (signal.aborted) return
              if (
                PeerErrors.isDirect(
                  error,
                  'HUB_ACTIVATION_FAILED',
                  'HUB_ACTIVATION_INTERRUPTED',
                  'HUB_ACTIVATION_OUTCOME_UNKNOWN',
                  'HUB_ACTIVATION_UNAVAILABLE',
                )
              )
                refused = true
              notify()
            },
            onSecurityNotice: (notice) => {
              if (signal.aborted) return
              if (notice.kind !== 'controllerAdoptionPending') refused = true
              notify()
            },
            onActivated: ({ epoch }) => {
              if (signal.aborted) return
              provedEpoch = epoch
              refused = false
              created.presence?.settled()
              notify()
            },
            onStrand: (event) => created.recovery?.strand(event),
            onRecovery: (event) => created.recovery?.observe(event),
            onReconcile: () => created.reconcile(),
            ...(record.anchored ? {} : { isLogClosed }),
            ...(creatorManaged
              ? {
                  onUnproven: () => load.report(record.groupID, 'unproven'),
                }
              : {}),
            onHubFailure: (error) => {
              if (!signal.aborted) hubFailed(error)
            },
            onAppDeliveryStalled: (event) => {
              stalled.set(event.topicID, event)
              emit('deliveryStalled', event)
            },
            onAppDeliveryResumed: (event) => {
              stalled.delete(event.topicID)
              emit('deliveryResumed', event)
            },
          }),
      })
      const usable = () =>
        !work.signal.aborted &&
        runtimes.get(record.groupID) === created &&
        record.status === 'active' &&
        !failures.has(record.groupID) &&
        !created.status().stopped
      const eligible = () => usable() && !isLogClosed()
      const announcing = () => eligible() && hubStatus === 'connected' && created.status().settled
      activating = () => announcing() && !refused && !created.status().activated
      created.presence = createDevicePresence({
        prepare: preparePresence,
        local: () => projectedPresence.get(),
        announcedClock: () => presenceRecords.announcedClock(record.groupID),
        eligible: () => announcing() && created.status().activated,
        activating,
        outboxSize: async () => {
          const groupStore = await storage.group(storage.base, record.groupID)
          const outbox = await groupStore.appOutbox.list()
          return outbox.length
        },
        send: (value) =>
          created.run(async () => {
            if (presenceSurface == null)
              throw DeviceErrors.create('PRESENCE_UNAVAILABLE', { message: 'Presence unavailable' })
            await presenceSurface.dispatch('presence/announce', { data: value })
          }),
        markAnnounced: (value) =>
          presenceRecords.markAnnounced({ ...value, groupID: record.groupID }),
        membership,
        now: () => params.runtime.monotonicNow(),
        scheduler,
        logger: params.logger,
      })
      if (selected != null)
        created.tunnels = createGroupTunnels<Protocols>({
          groupID: record.groupID,
          localDID: params.identity.id,
          hasHub: record.designatedHubURL != null,
          definitions: selected.tunnels,
          allDefinitions: params.tunnels ?? {},
          slots: tunnelSlots,
          runtime: params.runtime,
          scheduler,
          logger: params.logger,
          group: () => view,
          groupEpoch: () => registry.registry.groupEpoch(record.groupID),
          readHandle: (fn) => registry.registry.readHandle({ groupID: record.groupID, fn }),
          isMoving: isLogClosed,
          refusal: () => created.refusal(),
        })
      created.recovery = createDeviceRecovery({
        groupID: record.groupID,
        runtime: params.runtime,
        scheduler,
        epoch: () => registry.registry.groupEpoch(record.groupID),
        eligible,
        isLocal: record.designatedHubURL == null,
        run: () =>
          work.run(() =>
            created.run(async (peer) => {
              if (!eligible())
                throw DeviceErrors.create('RECOVERY_UNAVAILABLE', {
                  message: 'Group recovery is unavailable',
                })
              return commits.recover(peer, usable)
            }),
          ),
        logger: params.logger,
      })
      created.recovery.events.on('changed', () => notify())
      created.recovery.events.on('advanced', () => created.reconcile())
      return created
    }
    let runtime = await buildRuntime()
    groupCommits.set(record.groupID, commits)
    const restart = async () => {
      const current = await raceSignal(
        (async () => (await storage.device(storage.base)).groups.get(record.groupID))(),
        work.signal,
      )
      work.signal.throwIfAborted()
      if (current?.status !== 'active') {
        failures.delete(record.groupID)
        return
      }
      if (current.membership !== record.membership)
        membership.acceptedAt = params.runtime.monotonicNow()
      refresh(record, current)
      try {
        await runtime.stop(failures.get(record.groupID))
      } catch (error) {
        params.logger?.warn('Group shutdown failed', { groupID: record.groupID, error })
      }
      work.signal.throwIfAborted()
      lifetime = new AbortController()
      stalled.clear()
      runtime = await buildRuntime()
      runtimes.set(record.groupID, runtime)
      failures.delete(record.groupID)
      notify()
      void start(record.groupID, runtime)
    }
    restarts.set(record.groupID, async (release) => {
      try {
        await restart()
      } finally {
        release?.()
        if (!work.signal.aborted) reportHub(record)
      }
    })
    const active = (status: GroupRuntimeStatus): boolean =>
      record.anchored
        ? status.activated && provedEpoch === registry.registry.groupEpoch(record.groupID)
        : status.replayed
    const health = (): GroupHealth => {
      const status = runtime.status()
      return groupHealth({
        local: record.designatedHubURL == null,
        hub: hubStatus,
        activation: active(status) ? 'active' : refused ? 'refused' : 'pending',
        running: record.status === 'active' && !failures.has(record.groupID) && status.running,
        settled: status.settled,
        settlementError: status.stopped ? undefined : status.error,
        failed: failures.get(record.groupID),
        recovery: runtime.recovery?.state() ?? { recovery: 'idle', refused: false },
        move: mover.health(record),
      })
    }
    notify = () => {
      const next = health()
      if (lastHealth == null || !equalHealth(lastHealth, next)) {
        lastHealth = next
        emit('healthChanged', { groupID: record.groupID, health: next })
      }
    }
    notifications.set(record.groupID, notify)
    const builders = createHostCalls()
    const view: DeviceGroup<Protocols> = createDeviceGroupView({
      builders,
      services: () => selection,
      catchUp: createGroupCatchUp<Protocols>({
        record: () => record,
        runtime: () => runtime,
        commits,
        isBlocked: () => isHookRunning() || builders.isRunning(),
      }),
      members: createGroupPresence({
        groupID: record.groupID,
        did: params.identity.id,
        local: () => record.designatedHubURL == null,
        members: async () =>
          (await registry.snapshot(record.groupID)).members.map((member) => member.id),
        records: presenceRecords,
        signal: () => AbortSignal.any([work.signal, lifetime.signal]),
        activating: () => activating(),
        run: (fn) =>
          runtime.run(async () => {
            if (presenceSurface == null)
              throw DeviceErrors.create('PRESENCE_UNAVAILABLE', { message: 'Presence unavailable' })
            return fn(presenceSurface)
          }),
        now: () => params.runtime.now(),
        logger: params.logger,
      }),
      health,
      recover: () => {
        if (failures.has(record.groupID))
          return Promise.reject(asRefusal(failures.get(record.groupID)))
        if (record.designatedHubURL == null) return Promise.reject(new NoHubError())
        if (runtime.recovery == null)
          return Promise.reject(
            DeviceErrors.create('RECOVERY_UNAVAILABLE', {
              message: 'Group recovery is unavailable',
            }),
          )
        return runtime.recovery.recover()
      },
      record: () => record,
      forget: forget == null ? undefined : () => forget(record.groupID),
      setHub: setHub == null ? undefined : (hub) => setHub(record.groupID, hub),
      commits,
      runtime: () => runtime,
      stalled,
      currentRecord: async () => {
        const deviceStore = await storage.device(storage.base)
        const current = await deviceStore.groups.get(record.groupID)
        if (current == null)
          throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record missing' })
        refresh(record, current)
        return current
      },
      snapshot: () =>
        work.run(async () => {
          const deviceStore = await storage.device(storage.base)
          const current = await deviceStore.groups.get(record.groupID)
          if (current != null) refresh(record, current)
          return await registry.snapshot(record.groupID)
        }),
    })
    runtimes.set(record.groupID, runtime)
    views.set(record.groupID, view)
    if (!background) {
      await registry.snapshot(record.groupID)
      services()
    }
    if (record.status === 'removed') {
      load.prunePresence(record.groupID)
      try {
        await runtime.stop(
          DeviceErrors.create('GROUP_NOT_ACTIVE', { message: 'Group has no active peer' }),
        )
      } catch (error) {
        params.logger?.warn('Removed group settlement failed', { groupID: record.groupID, error })
        throw error
      }
    }
    notify()
    if (background && record.status === 'active') {
      void start(record.groupID, runtime)
      if (record.hubChange != null) mover.wake(record.groupID)
    }
    return view
  }
  load.prunePresence = (groupID: string) => {
    void presenceRecords
      .prune(groupID)
      .catch((error) => params.logger?.warn('Presence pruning failed', { groupID, error }))
  }
  load.update = (groupID: string, changes: Partial<GroupRecord>) => {
    const record = records.get(groupID)
    if (record != null) {
      change(record, changes)
      notifications.get(groupID)?.()
    }
  }
  load.hubChanged = ({ groupID, hubChange, revision }: SavedHubChange) => {
    const record = records.get(groupID)
    if (record == null) return
    change(record, { hubChange, revision })
    const runtime = runtimes.get(groupID)
    if (runtime?.status().closed) runtime.tunnels?.moving()
    notifications.get(groupID)?.()
    mover.changed(groupID, hubChange)
  }
  load.refresh = (latest: GroupRecord) => {
    const record = records.get(latest.groupID)
    if (record == null) return
    if (latest.revision > record.revision) {
      change(record, latest)
      runtimes.get(latest.groupID)?.status()
      notifications.get(latest.groupID)?.()
    }
    reportHub(record)
  }
  load.readsOldHub = (groupID: string) => {
    const record = records.get(groupID)
    return record != null && closesLog(record) && record.hubChange?.readOwed === true
  }
  load.notify = (groupID: string) => notifications.get(groupID)?.()
  load.report = (groupID: string, reason: Exclude<RecoveryReason, 'manual'>) => {
    if (records.get(groupID)?.status === 'active' && !failures.has(groupID))
      runtimes.get(groupID)?.recovery?.report(reason)
  }
  load.epochChanged = (groupID: string) => notifications.get(groupID)?.()
  load.decryptFailure = (event: DecryptFailure) => {
    const epoch = registry.registry.groupEpoch(event.groupID)
    if (isRatchetWindowExceeded(event.error) && (event.epoch == null || event.epoch === epoch))
      load.report(event.groupID, 'ratchetWindow')
  }
  return load
}
