import { RequestError } from '@enkaku/client'
import { HubError } from '@kumiai/hub-protocol'
import { isRatchetWindowExceeded } from '@kumiai/mls'
import type { DecryptFailure } from '@kumiai/mls-rpc'
import type { AppDeliveryStalled, ProtocolSurface } from '@kumiai/rpc'

import { decodeCommitRecord } from './commit-record.js'
import { createDeviceGroupCommits } from './commits.js'
import type {
  CreateDeviceParams,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
  GroupHealth,
} from './device-types.js'
import { GroupRecordConflictError, NoHubError } from './errors.js'
import { createDeviceGroupView } from './group.js'
import { createGroupPresence } from './group-members.js'
import { buildDeviceGroupPeer } from './group-peer.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import { createGroupRuntime, type GroupRuntime } from './group-runtime.js'
import { equalHealth, groupHealth } from './health.js'
import { SettlementHookError } from './hook-errors.js'
import type { DeviceHubConnections } from './hub-connections.js'
import { awaitSourceWork } from './hub-source.js'
import { createLocalLogHub } from './local-log-hub.js'
import { createDevicePresence } from './presence.js'
import { createLocalPresence, type LocalPresence } from './presence-local.js'
import { PRESENCE_PROTOCOL, type presenceProtocol } from './presence-protocol.js'
import { createPresenceRecords, type PresenceRecords } from './presence-records.js'
import type { GroupRecord } from './records.js'
import { createDeviceRecovery, type RecoveryReason } from './recovery.js'
import type { TaskScope } from './tasks.js'

export type GroupLoaderParams<TScope, Protocols extends DeviceProtocols> = {
  presenceRecords?: PresenceRecords
  localPresence?: LocalPresence
  params: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  hubs: DeviceHubConnections
  work: TaskScope
  emit<Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]): void
  start: (groupID: string, runtime: GroupRuntime<Protocols>) => Promise<void>
  fail: (groupID: string, runtime: GroupRuntime<Protocols>, error: unknown) => Promise<void>
  runtimes: Map<string, GroupRuntime<Protocols>>
  views: Map<string, DeviceGroup<Protocols>>
  restarts: Map<string, () => Promise<void>>
  failures: Map<string, unknown>
  forget?(groupID: string): Promise<void>
}
export function createDeviceGroupLoader<TScope, Protocols extends DeviceProtocols>({
  params,
  presenceRecords: suppliedRecords,
  localPresence: suppliedLocal,
  registry,
  hubs,
  work,
  emit,
  start,
  fail,
  runtimes,
  views,
  restarts,
  failures,
  forget,
}: GroupLoaderParams<TScope, Protocols>) {
  const { storage } = params
  const presenceRecords =
    suppliedRecords ??
    createPresenceRecords({
      storage,
      did: params.identity.id,
      members: async (groupID) =>
        (await registry.snapshot(groupID)).members.map((member) => member.id),
      emit: (event) => emit('presenceChanged', event),
    })
  const localPresence =
    suppliedLocal ??
    createLocalPresence({
      storage,
      did: params.identity.id,
      changed: () => {},
      now: () => params.runtime.now(),
    })
  const records = new Map<string, GroupRecord>()
  const notifications = new Map<string, () => void>()
  const load = async (record: GroupRecord, background = true) => {
    work.signal.throwIfAborted()
    records.set(record.groupID, record)
    const commits = createDeviceGroupCommits({
      device: params,
      registry,
      groupID: record.groupID,
      onReconcile: (): void => runtime.reconcile(),
    })
    let presenceSurface: ProtocolSurface<typeof presenceProtocol> | undefined
    const membership = { acceptedAt: params.runtime.monotonicNow() }
    let lifetime = new AbortController()
    let hubStatus: GroupHealth['hub'] = record.designatedHubURL == null ? 'none' : 'connecting'
    let provedEpoch: number | undefined
    let refused = false
    let lastHealth: GroupHealth | undefined
    let notify = () => {}
    const stalled = new Map<string, AppDeliveryStalled>()
    const buildRuntime = () => {
      provedEpoch = undefined
      refused = false
      hubStatus = record.designatedHubURL == null ? 'none' : 'connecting'
      const created: GroupRuntime<Protocols> = createGroupRuntime<Protocols>({
        groupID: record.groupID,
        hubURL: record.designatedHubURL ?? undefined,
        logger: params.logger,
        onChange: () => {
          if (created.status().stopped) lifetime.abort()
          if (created.status().settled) created.presence?.settled()
          notify()
        },
        source: async (signal) => {
          await registry.snapshot(record.groupID)
          await presenceRecords.prune(record.groupID)
          await commits.journal.get()
          for (const receipt of record.receipts) decodeCommitRecord(receipt.journal)
          const latest = await (await storage.device(storage.base)).groups.get(record.groupID)
          if (latest == null) throw new Error('Group record missing')
          Object.assign(record, latest)
          if (record.designatedHubURL != null) {
            const hubURL = record.designatedHubURL
            const hub = await hubs.acquire({
              hubURL,
              hint: record.hubServerDIDHint,
              hubStoreID: record.source?.hubStoreID ?? record.hubStoreID ?? undefined,
              signal,
              onStatus: (status) => {
                emit('hubStatus', { hubURL, status })
              },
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
            const source = await hubs.source(hubURL, hub, signal)
            signal.throwIfAborted()
            await hubs.confirm(hubURL)
            const savedSource = await storage.withTransaction(storage.base, async (tx) => {
              const records = (await storage.device(tx)).groups
              const current = await records.get(record.groupID)
              if (current == null) throw new Error('Group record missing')
              if (current.source == null && !(await records.replace({ ...current, source })))
                throw new GroupRecordConflictError(record.groupID)
              storage.onCommit(tx, () =>
                Object.assign(record, { ...current, source: current.source ?? source }),
              )
              return current.source ?? source
            })
            return {
              hub,
              logSource: savedSource.logSource,
              hubStoreID: savedSource.hubStoreID ?? undefined,
            }
          }
          if (record.source == null) throw new Error('Local group has no log source')
          const ports = await storage.group(storage.base, record.groupID)
          return {
            hub: createLocalLogHub({ store: ports.localLog, logger: params.logger }),
            logSource: record.source.logSource,
          }
        },
        stopped: async () => {
          await commits.drained()
          const current = await (await storage.device(storage.base)).groups.get(record.groupID)
          if (current?.status === 'removed') await commits.settle()
        },
        retry: (error) =>
          error instanceof SettlementHookError ||
          error instanceof HubError ||
          error instanceof RequestError ||
          (error instanceof Error &&
            (error.name === 'SettlementPendingError' ||
              error.name === 'RecoveryRequiredError' ||
              error.name === 'RequestTimeoutError' ||
              error.name === 'HubUnavailableError' ||
              error.name === 'TypeError' ||
              error.message.includes('connection') ||
              error.message.includes('transport'))),
        onFailure: (error) => {
          void fail(record.groupID, created, error)
        },
        settle: async (peer, signal) => {
          if (record.designatedHubURL != null) {
            const hubURL = record.designatedHubURL
            const hub = await hubs.acquire({
              hubURL,
              hint: record.hubServerDIDHint,
              hubStoreID: record.source?.hubStoreID ?? undefined,
              signal,
              onStatus: () => {},
            })
            await hubs.source(hubURL, hub, signal)
            await hubs.confirm(hubURL)
          }
          await commits.replay(peer)
          signal.throwIfAborted()
          const ports = await storage.group(storage.base, record.groupID)
          const cursor = await ports.appOutbox.getCommitCursor()
          signal.throwIfAborted()
          if (
            cursor != null &&
            cursor.stranded !== true &&
            cursor.epoch === registry.registry.groupEpoch(record.groupID)
          )
            created.recovery?.caughtUp()
          notify()
        },
        build: (source, signal) =>
          buildDeviceGroupPeer({
            device: params,
            presenceRecords,
            localPresence,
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
              if (error instanceof Error && error.name === 'HubActivationError') refused = true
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
              notify()
            },
            onStrand: (event) => created.recovery?.strand(event),
            onRecovery: (event) => created.recovery?.observe(event),
            onReconcile: () => created.reconcile(),
            onFailure: (error) => {
              if (!signal.aborted)
                void fail(record.groupID, created, error).catch((error) =>
                  params.logger?.warn('Group failure handling failed', { error }),
                )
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
      const eligible = () =>
        !work.signal.aborted &&
        runtimes.get(record.groupID) === created &&
        record.status === 'active' &&
        !failures.has(record.groupID) &&
        !created.status().stopped
      created.presence = createDevicePresence({
        local: () => localPresence.get(),
        announcedClock: () => presenceRecords.announcedClock(record.groupID),
        eligible: () =>
          eligible() &&
          hubStatus === 'connected' &&
          created.status().settled &&
          created.status().activated,
        outboxSize: async () =>
          (await (await storage.group(storage.base, record.groupID)).appOutbox.list()).length,
        send: (value) =>
          created.run(async () => {
            if (presenceSurface == null) throw new Error('Presence unavailable')
            await presenceSurface.dispatch('presence/announce', { data: value })
          }),
        markAnnounced: (value) =>
          presenceRecords.markAnnounced({ ...value, groupID: record.groupID }),
        membership,
        now: () => params.runtime.monotonicNow(),
        logger: params.logger,
      })
      created.recovery = createDeviceRecovery({
        groupID: record.groupID,
        runtime: params.runtime,
        epoch: () => registry.registry.groupEpoch(record.groupID),
        eligible,
        run: () =>
          work.run(() =>
            created.run(async (peer) => {
              if (!eligible()) throw new Error('Group recovery is unavailable')
              return commits.recover(peer, eligible)
            }),
          ),
        onChange: () => notify(),
        logger: params.logger,
      })
      return created
    }
    let runtime = buildRuntime()
    restarts.set(record.groupID, async () => {
      const current = await awaitSourceWork({
        work: (async () => (await storage.device(storage.base)).groups.get(record.groupID))(),
        signal: work.signal,
      })
      work.signal.throwIfAborted()
      if (current?.status !== 'active') {
        failures.delete(record.groupID)
        return
      }
      if (current.membership !== record.membership)
        membership.acceptedAt = params.runtime.monotonicNow()
      Object.assign(record, current)
      try {
        await runtime.stop(failures.get(record.groupID))
      } catch (error) {
        params.logger?.warn('Group shutdown failed', { groupID: record.groupID, error })
      }
      work.signal.throwIfAborted()
      lifetime = new AbortController()
      stalled.clear()
      runtime = buildRuntime()
      runtimes.set(record.groupID, runtime)
      failures.delete(record.groupID)
      notify()
      void start(record.groupID, runtime)
    })
    const active = (status: ReturnType<typeof runtime.status>): boolean =>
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
    const view: DeviceGroup<Protocols> = createDeviceGroupView({
      members: createGroupPresence({
        groupID: record.groupID,
        did: params.identity.id,
        local: () => record.designatedHubURL == null,
        members: async () =>
          (await registry.snapshot(record.groupID)).members.map((member) => member.id),
        records: presenceRecords,
        signal: () => AbortSignal.any([work.signal, lifetime.signal]),
        run: (fn) =>
          runtime.run(async () => {
            if (presenceSurface == null) throw new Error('Presence unavailable')
            return fn(presenceSurface)
          }),
        now: () => params.runtime.now(),
        logger: params.logger,
      }),
      health,
      recover: () => {
        if (failures.has(record.groupID)) return Promise.reject(failures.get(record.groupID))
        if (record.designatedHubURL == null) return Promise.reject(new NoHubError())
        if (runtime.recovery == null)
          return Promise.reject(new Error('Group recovery is unavailable'))
        return runtime.recovery.recover()
      },
      record: () => record,
      forget: forget == null ? undefined : () => forget(record.groupID),
      commits,
      runtime: () => runtime,
      stalled,
      currentRecord: async () => {
        const current = await (await storage.device(storage.base)).groups.get(record.groupID)
        if (current == null) throw new Error('Group record missing')
        Object.assign(record, current)
        return current
      },
      snapshot: () =>
        work.run(async () => {
          const current = await (await storage.device(storage.base)).groups.get(record.groupID)
          if (current != null) Object.assign(record, current)
          return await registry.snapshot(record.groupID)
        }),
    })
    runtimes.set(record.groupID, runtime)
    views.set(record.groupID, view)
    if (!background) await registry.snapshot(record.groupID)
    if (record.status === 'removed') {
      await presenceRecords.prune(record.groupID)
      try {
        await runtime.stop(new Error('Group has no active peer'))
      } catch (error) {
        params.logger?.warn('Removed group settlement failed', { groupID: record.groupID, error })
        throw error
      }
    }
    notify()
    if (background && record.status === 'active') void start(record.groupID, runtime)
    return view
  }
  load.update = (groupID: string, changes: Partial<GroupRecord>) => {
    const record = records.get(groupID)
    if (record != null) {
      Object.assign(record, changes)
      notifications.get(groupID)?.()
    }
  }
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
