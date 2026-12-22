import { normalizeDID } from '@kokuin/token'
import { commitLedgerEntries, createGroup, encodeGroupAnchor } from '@kumiai/mls'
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
import { GroupRecordConflictError } from './errors.js'
import { createDeviceGroupView } from './group.js'
import { buildDeviceGroupPeer } from './group-peer.js'
import { createDeviceGroupRegistry } from './group-registry.js'
import { createGroupRuntime, type GroupRuntime } from './group-runtime.js'
import { createLocalLogHub } from './local-log-hub.js'
import type { GroupRecord } from './records.js'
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
        await params.hooks?.joined?.(tx, structuredClone(event))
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
  let disposing: Promise<void> | undefined
  const load = async (record: GroupRecord) => {
    await registry.snapshot(record.groupID)
    work.signal.throwIfAborted()
    const stalled = new Map<string, AppDeliveryStalled>()
    const runtime: GroupRuntime<Protocols> = createGroupRuntime<Protocols>({
      source: async () => {
        if (record.source?.hubURL != null || record.designatedHubURL != null)
          throw new Error('Hub groups are not supported yet')
        if (record.source == null) throw new Error('Local group has no log source')
        const ports = await storage.group(storage.base, record.groupID)
        return {
          hub: createLocalLogHub({ store: ports.localLog, logger: params.logger }),
          logSource: record.source.logSource,
        }
      },
      build: (source) =>
        buildDeviceGroupPeer({
          device: params,
          registry,
          group: view,
          source,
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
      record,
      runtime,
      stalled,
      pending: async () => (await storage.group(storage.base, record.groupID)).pendingFrames.list(),
      snapshot: () => work.run(() => registry.snapshot(record.groupID)),
    })
    runtimes.set(record.groupID, runtime)
    views.set(record.groupID, view)
    if (record.status === 'active') await runtime.start()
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
        const created = await createGroup({
          identity: params.identity,
          groupID,
          now: params.runtime.now,
          crypto: params.crypto,
        })
        if (input.ledgerEntries != null) {
          const tokens = await input.ledgerEntries(snapshotOf(created.group))
          if (tokens.length > 0)
            created.group = (
              await commitLedgerEntries({ group: created.group, identity: params.identity, tokens })
            ).newGroup
        }
        work.signal.throwIfAborted()
        const localStoreID = await (await storage.group(storage.base, groupID)).localLog.storeID()
        const record = await storage.withTransaction(storage.base, async (tx) => {
          const value: GroupRecord = {
            groupID,
            revision: 0,
            status: 'active',
            membership: 0,
            anchored: false,
            anchor: encodeGroupAnchor(created.group.anchor),
            hubStoreID: null,
            designatedHubURL: null,
            source: { logSource: `loopback:${localStoreID}`, hubURL: null, hubStoreID: null },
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
          return value
        })
        work.signal.throwIfAborted()
        try {
          return await load(record)
        } catch (error) {
          failures.set(groupID, error)
          await runtimes.get(groupID)?.stop()
          throw error
        }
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
        await work.settled()
        try {
          await registry.registry.dispose()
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
    for (const record of await store.groups.list()) {
      if (record.status === 'forgotten') continue
      try {
        await load(record)
      } catch (error) {
        failures.set(record.groupID, error)
        const runtime = runtimes.get(record.groupID)
        try {
          await runtime?.stop()
        } catch (stopError) {
          failures.set(
            record.groupID,
            new AggregateError([error, stopError], 'Group start and shutdown failed'),
          )
        }
        emitter.fire('groupFailed', { groupID: record.groupID, error })
      }
    }
    return device
  } catch (error) {
    await device.dispose()
    throw error
  }
}
