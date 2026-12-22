import { normalizeDID } from '@kokuin/token'
import {
  type CreateGroupResult,
  commitLedgerEntries,
  createGroup,
  encodeGroupAnchor,
} from '@kumiai/mls'
import { createHubAnchoredGroup } from '@kumiai/mls-rpc'
import type { AppDeliveryStalled } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { EventEmitter } from '@sozai/event'

import type {
  CreateDeviceParams,
  Device,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
} from './device-types.js'
import { ControllerSignerMissingError, GroupRecordConflictError } from './errors.js'
import { createDeviceGroupView } from './group.js'
import { buildDeviceGroupPeer } from './group-peer.js'
import { createDeviceGroupRegistry } from './group-registry.js'
import { createGroupRuntime, type GroupRuntime } from './group-runtime.js'
import { createDeviceHubConnections } from './hub-connections.js'
import { createLocalLogHub } from './local-log-hub.js'
import type { GroupRecord, LogSource } from './records.js'
import { snapshotOf } from './snapshot.js'
import { createTaskScope } from './tasks.js'

export async function createDevice<TScope, Protocols extends DeviceProtocols>(
  params: CreateDeviceParams<TScope, Protocols>,
): Promise<Device<Protocols>> {
  for (const name of Object.keys(params.protocols)) {
    if (name.startsWith('device/') || name.startsWith('kumiai/'))
      throw new Error(`Reserved protocol: ${name}`)
  }
  const { storage } = params
  const work = createTaskScope()
  const groupRecords = new Map<string, GroupRecord>()
  const joining = new Set<string>()
  const views = new Map<string, DeviceGroup<Protocols>>()
  const runtimes = new Map<string, GroupRuntime<Protocols>>()
  const failures = new Map<string, unknown>()
  const emitter = new EventEmitter<DeviceEventMap>()
  const events = {
    on: <Name extends keyof DeviceEventMap>(
      name: Name,
      listener: (event: DeviceEventMap[Name]) => void,
    ) =>
      emitter.on(name, (event) => {
        try {
          void Promise.resolve(listener(structuredClone(event))).catch((error) => {
            params.logger?.warn('Device listener failed', { error })
          })
        } catch (error) {
          params.logger?.warn('Device listener failed', { error })
        }
      }),
  }
  const registry = createDeviceGroupRegistry({
    ...params,
    hooks: {
      joined: async (tx, event) => {
        joining.add(event.snapshot.groupID)
        try {
          await params.hooks?.joined?.(tx, structuredClone(event))
        } finally {
          joining.delete(event.snapshot.groupID)
        }
        storage.onCommit(tx, () => emitter.fire('groupJoined', event))
      },
      stateChanged: async (tx, change) => {
        await params.hooks?.stateChanged?.(tx, structuredClone(change))
        storage.onCommit(tx, () => {
          emitter.fire('stateChanged', change)
          if (change.selfRemoved) {
            emitter.fire('groupLeft', { groupID: change.after.groupID })
            void runtimes
              .get(change.after.groupID)
              ?.stop()
              .catch((error) => {
                params.logger?.warn('Removed group shutdown failed', { error })
              })
          }
        })
      },
    },
  })
  const hubs = createDeviceHubConnections(params)
  let disposing: Promise<void> | undefined
  const start = (groupID: string, runtime: GroupRuntime<Protocols>) => {
    void work
      .run(async () => {
        try {
          await runtime.start()
          failures.delete(groupID)
        } catch (error) {
          if (work.signal.aborted) return
          failures.set(groupID, error)
          emitter.fire('groupFailed', { groupID, error })
        }
      })
      .catch(() => {})
  }
  const load = async (record: GroupRecord, background = true) => {
    groupRecords.set(record.groupID, record)
    await registry.snapshot(record.groupID)
    work.signal.throwIfAborted()
    const stalled = new Map<string, AppDeliveryStalled>()
    const runtime: GroupRuntime<Protocols> = createGroupRuntime<Protocols>({
      groupID: record.groupID,
      hubURL: record.designatedHubURL ?? undefined,
      logger: params.logger,
      source: async (signal) => {
        const latest = await (await storage.device(storage.base)).groups.get(record.groupID)
        if (latest == null) throw new Error('Group record missing')
        Object.assign(record, latest)
        if (record.designatedHubURL != null) {
          const hubURL = record.designatedHubURL
          const hub = await hubs.acquire({
            hubURL,
            hubStoreID: record.source?.hubStoreID ?? record.hubStoreID ?? undefined,
            signal,
            onStatus: (status) => emitter.fire('hubStatus', { hubURL, status }),
          })
          const source = await hubs.source(hubURL, hub, signal)
          signal.throwIfAborted()
          await storage.withTransaction(storage.base, async (tx) => {
            const records = (await storage.device(tx)).groups
            const current = await records.get(record.groupID)
            if (current == null) throw new Error('Group record missing')
            if (current.source == null && !(await records.replace({ ...current, source })))
              throw new GroupRecordConflictError(record.groupID)
            await hubs.confirm(tx, hubURL)
            storage.onCommit(tx, () =>
              Object.assign(record, { ...current, source: current.source ?? source }),
            )
          })
          if (record.source == null) throw new Error('Missing saved hub source')
          return {
            hub,
            logSource: record.source.logSource,
            hubStoreID: record.source.hubStoreID ?? undefined,
          }
        }
        if (record.source == null) throw new Error('Local group has no log source')
        const ports = await storage.group(storage.base, record.groupID)
        return {
          hub: createLocalLogHub({ store: ports.localLog, logger: params.logger }),
          logSource: record.source.logSource,
        }
      },
      build: (source, signal) =>
        buildDeviceGroupPeer({
          device: params,
          registry,
          group: view,
          source,
          signal,
          onAppDeliveryStalled: (event) => {
            stalled.set(event.topicID, event)
            emitter.fire('deliveryStalled', event)
          },
          onAppDeliveryResumed: (event) => {
            stalled.delete(event.topicID)
            emitter.fire('deliveryResumed', event)
          },
        }),
    })
    const view: DeviceGroup<Protocols> = createDeviceGroupView({
      record: () => groupRecords.get(record.groupID) ?? record,
      runtime,
      stalled,
      currentRecord: async () => {
        const current = await (await storage.device(storage.base)).groups.get(record.groupID)
        if (current == null) throw new Error('Group record missing')
        groupRecords.set(record.groupID, current)
        return current
      },
      snapshot: () =>
        work.run(async () => {
          const current = await (await storage.device(storage.base)).groups.get(record.groupID)
          if (current != null) groupRecords.set(record.groupID, current)
          return await registry.snapshot(record.groupID)
        }),
    })
    runtimes.set(record.groupID, runtime)
    views.set(record.groupID, view)
    if (background && record.status === 'active') start(record.groupID, runtime)
    return view
  }
  const device: Device<Protocols> = {
    did: normalizeDID(params.identity.id),
    events,
    groups: () => [...views.values()],
    group: (groupID) => views.get(groupID),
    failedGroups: () => [...failures].map(([groupID, error]) => ({ groupID, error })),
    createGroup: (input = {}) =>
      work.run(async () => {
        const groupID = input.groupID ?? toB64U(params.runtime.getRandomValues(new Uint8Array(24)))
        const hubURL = input.hub == null ? null : hubs.canonical(input.hub)
        const anchored = hubURL != null && input.anchored !== false
        if (anchored && params.controllerSigner == null) throw new ControllerSignerMissingError()
        let source: LogSource | null = null
        if (anchored && hubURL != null) {
          const hub = await hubs.acquire({
            hubURL,
            signal: work.signal,
            onStatus: (status) => emitter.fire('hubStatus', { hubURL, status }),
          })
          source = await hubs.source(hubURL, hub, work.signal)
          await hubs.checkChains(hubURL, hub, work.signal)
        }
        work.signal.throwIfAborted()
        const localStoreID =
          hubURL == null
            ? await (await storage.group(storage.base, groupID)).localLog.storeID()
            : null
        const record = await storage.withTransaction(storage.base, async (tx) => {
          const persist = async (created: CreateGroupResult) => {
            if (input.ledgerEntries != null) {
              const tokens = await input.ledgerEntries(snapshotOf(created.group))
              if (anchored && tokens.length > 0)
                throw new Error(
                  'Anchored initial ledger entries require preparation before hub registration',
                )
              if (tokens.length > 0)
                created.group = (
                  await commitLedgerEntries({
                    group: created.group,
                    identity: params.identity,
                    tokens,
                  })
                ).newGroup
            }
            const value: GroupRecord = {
              groupID,
              revision: 0,
              status: 'active',
              membership: 0,
              anchored,
              anchor: encodeGroupAnchor(created.group.anchor),
              hubStoreID: anchored ? (source?.hubStoreID ?? null) : null,
              designatedHubURL: hubURL,
              source:
                hubURL == null
                  ? { logSource: `loopback:${localStoreID}`, hubURL: null, hubStoreID: null }
                  : source,
              hubChange: null,
              installedPublishID: null,
              receipts: [],
            }
            if (!(await (await storage.device(tx)).groups.insert(value)))
              throw new GroupRecordConflictError(groupID)
            await registry.seed({
              groupID,
              handle: created.group,
              scope: tx,
              cause: 'create',
              appData: input.appData,
            })
            if (source != null && hubURL != null) await hubs.confirm(tx, hubURL)
            return value
          }
          const creation = {
            identity: params.identity,
            groupID,
            now: params.runtime.now,
            crypto: params.crypto,
          }
          if (anchored) {
            if (params.controllerSigner == null) throw new ControllerSignerMissingError()
            let saved: GroupRecord | undefined
            await createHubAnchoredGroup({
              ...creation,
              controllerSigner: params.controllerSigner,
              registrationStore: (await storage.group(tx, groupID)).registration,
              persist: async (result) => {
                saved = await persist(result)
              },
            })
            if (saved == null) throw new Error('Anchored creation did not persist')
            return saved
          }
          return await persist(await createGroup(creation))
        })
        work.signal.throwIfAborted()
        return await load(record)
      }),
    retryHubs: () =>
      work.run(async () => {
        await hubs.retry()
        for (const [groupID, runtime] of runtimes)
          if (failures.has(groupID)) start(groupID, runtime)
      }),
    dispose: () => {
      work.close()
      disposing ??= (async () => {
        const errors: Array<unknown> = []
        const stop = async (runtime: GroupRuntime<Protocols>) => {
          try {
            await runtime.stop()
          } catch (error) {
            errors.push(error)
          }
        }
        await Promise.all([...runtimes.values()].map(stop))
        const waiting = setTimeout(() => {
          for (const groupID of joining)
            params.logger?.warn('Group hook is still waiting', { groupID })
        }, 5000)
        try {
          await work.settled()
        } finally {
          clearTimeout(waiting)
        }
        try {
          await registry.registry.dispose()
        } catch (error) {
          errors.push(error)
        }
        try {
          await hubs.dispose()
        } catch (error) {
          errors.push(error)
        }
        if (errors.length > 0) throw new AggregateError(errors, 'Device shutdown failed')
      })()
      return disposing
    },
  }
  try {
    const store = await storage.device(storage.base)
    const owner = await store.claimOwner(device.did)
    if (normalizeDID(owner) !== device.did)
      throw new Error('Device storage belongs to another identity')
    const records = (await store.groups.list()).filter((record) => record.status !== 'forgotten')
    for (let index = 0; index < records.length; index += 4) {
      await Promise.all(
        records.slice(index, index + 4).map(async (record) => {
          try {
            await load(record, false)
          } catch (error) {
            failures.set(record.groupID, error)
            emitter.fire('groupFailed', { groupID: record.groupID, error })
          }
        }),
      )
    }
    for (const record of records) {
      const runtime = runtimes.get(record.groupID)
      if (runtime != null && record.status === 'active') start(record.groupID, runtime)
    }
    return device
  } catch (error) {
    await device.dispose()
    throw error
  }
}
