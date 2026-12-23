import { RequestError } from '@enkaku/client'
import { HubError } from '@kumiai/hub-protocol'
import type { AppDeliveryStalled } from '@kumiai/rpc'

import { decodeCommitRecord } from './commit-record.js'
import { createDeviceGroupCommits } from './commits.js'
import type {
  CreateDeviceParams,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
} from './device-types.js'
import { GroupRecordConflictError } from './errors.js'
import { createDeviceGroupView } from './group.js'
import { buildDeviceGroupPeer } from './group-peer.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import { createGroupRuntime, type GroupRuntime } from './group-runtime.js'
import { SettlementHookError } from './hook-errors.js'
import type { DeviceHubConnections } from './hub-connections.js'
import { createLocalLogHub } from './local-log-hub.js'
import type { GroupRecord } from './records.js'
import type { TaskScope } from './tasks.js'

export type GroupLoaderParams<TScope, Protocols extends DeviceProtocols> = {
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
  const records = new Map<string, GroupRecord>()
  const load = async (record: GroupRecord, background = true) => {
    work.signal.throwIfAborted()
    records.set(record.groupID, record)
    const commits = createDeviceGroupCommits({
      device: params,
      registry,
      groupID: record.groupID,
      onReconcile: (): void => runtime.reconcile(),
    })
    const stalled = new Map<string, AppDeliveryStalled>()
    const buildRuntime = () => {
      const created = createGroupRuntime<Protocols>({
        groupID: record.groupID,
        hubURL: record.designatedHubURL ?? undefined,
        logger: params.logger,
        source: async (signal) => {
          await registry.snapshot(record.groupID)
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
            const stopStatus = hub.events?.on('status', (status) => {
              if (status.type === 'connected') created.reconcile()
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
        },
        build: (source, signal) =>
          buildDeviceGroupPeer({
            device: params,
            commits,
            registry,
            group: view,
            source,
            signal,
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
      return created
    }
    let runtime = buildRuntime()
    restarts.set(record.groupID, async () => {
      const current = await (await storage.device(storage.base)).groups.get(record.groupID)
      if (current?.status !== 'active') {
        failures.delete(record.groupID)
        return
      }
      Object.assign(record, current)
      try {
        await runtime.stop(failures.get(record.groupID))
      } catch (error) {
        params.logger?.warn('Group shutdown failed', { groupID: record.groupID, error })
      }
      work.signal.throwIfAborted()
      stalled.clear()
      runtime = buildRuntime()
      runtimes.set(record.groupID, runtime)
      failures.delete(record.groupID)
      void start(record.groupID, runtime)
    })
    const view: DeviceGroup<Protocols> = createDeviceGroupView({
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
      try {
        await runtime.stop(new Error('Group has no active peer'))
      } catch (error) {
        params.logger?.warn('Removed group settlement failed', { groupID: record.groupID, error })
        throw error
      }
    }
    if (background && record.status === 'active') void start(record.groupID, runtime)
    return view
  }
  load.update = (groupID: string, changes: Partial<GroupRecord>) => {
    const record = records.get(groupID)
    if (record != null) Object.assign(record, changes)
  }
  return load
}
