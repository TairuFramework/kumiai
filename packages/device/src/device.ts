import { normalizeDID } from '@kokuin/token'
import { EventEmitter } from '@sozai/event'

import type {
  CreateDeviceParams,
  Device,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
} from './device-types.js'
import { createDeviceGroupCreator } from './group-creation.js'
import { createDeviceGroupLoader } from './group-loading.js'
import { createDeviceGroupRegistry } from './group-registry.js'
import type { GroupRuntime } from './group-runtime.js'
import { createDeviceHubConnections } from './hub-connections.js'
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
  const terminalRuntimes = new WeakSet<GroupRuntime<Protocols>>()
  const hubs = createDeviceHubConnections(params, async (hubURL, error) => {
    await Promise.all(
      [...views]
        .filter(([, view]) => view.hubURL === hubURL)
        .map(async ([groupID]) => {
          failures.set(groupID, error)
          emitter.fire('groupFailed', { groupID, error })
          const runtime = runtimes.get(groupID)
          if (runtime != null) {
            terminalRuntimes.add(runtime)
            await runtime.stop()
          }
        }),
    )
  })
  let disposing: Promise<void> | undefined
  const start = (groupID: string, runtime: GroupRuntime<Protocols>) => {
    void work
      .run(async () => {
        try {
          await runtime.start()
          failures.delete(groupID)
        } catch (error) {
          if (work.signal.aborted || terminalRuntimes.has(runtime)) return
          failures.set(groupID, error)
          emitter.fire('groupFailed', { groupID, error })
        }
      })
      .catch(() => {})
  }
  const restarts = new Map<string, () => Promise<void>>()
  const load = createDeviceGroupLoader({
    params,
    registry,
    hubs,
    work,
    emit: (name, event) => emitter.fire(name, event),
    start,
    runtimes,
    views,
    restarts,
  })
  const create = createDeviceGroupCreator({
    params,
    registry,
    hubs,
    work,
    onStatus: (event) => emitter.fire('hubStatus', event),
  })
  const device: Device<Protocols> = {
    did: normalizeDID(params.identity.id),
    events,
    groups: () => [...views.values()],
    group: (groupID) => views.get(groupID),
    failedGroups: () => [...failures].map(([groupID, error]) => ({ groupID, error })),
    createGroup: (input = {}) =>
      work.run(async () => {
        const record = await create(input)
        work.signal.throwIfAborted()
        return await load(record)
      }),
    retryHubs: () =>
      work.run(async () => {
        await hubs.retry()
        for (const [groupID, restart] of restarts) if (failures.has(groupID)) await restart()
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
