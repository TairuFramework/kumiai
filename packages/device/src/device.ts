import { normalizeDID } from '@kokuin/token'
import { createKeyedQueue, createMutex, raceSignal } from '@sozai/async'
import { EventEmitter } from '@sozai/event'

import type { DeviceGroupCommits } from './commits.js'
import type {
  CreateDeviceParams,
  Device,
  DeviceEventMap,
  DeviceGroup,
  DeviceProtocols,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import {
  DeviceDisposedError,
  GroupForgottenError,
  GroupRecordConflictError,
  ShutdownError,
} from './errors.js'
import { copyDeviceEvent } from './events.js'
import { createDeviceGroupCreator } from './group-creation.js'
import { createDeviceGroupLoader } from './group-loading.js'
import { createDeviceGroupRegistry } from './group-registry.js'
import type { GroupRuntime, StopRuntimeOptions } from './group-runtime.js'
import { createDeviceHubChange } from './hub-change.js'
import { createDeviceHubConnections } from './hub-connections.js'
import { createHubMover } from './hub-move.js'
import { createHubSwitch, type RestartGroup } from './hub-switch.js'
import { createDeviceJoins } from './joins.js'
import { createLocalPresence } from './presence-local.js'
import { createPresenceRecords } from './presence-records.js'
import type { GroupRecord } from './records.js'
import { createTaskScope } from './tasks.js'
import { createDeviceTunnelSlots } from './tunnel-limits.js'
import { checkTunnelDefinitions } from './tunnels.js'

export async function createDevice<TScope, Protocols extends DeviceProtocols>(
  params: CreateDeviceParams<TScope, Protocols>,
): Promise<Device<Protocols>> {
  for (const name of Object.keys(params.protocols)) {
    if (name.startsWith('device/') || name.startsWith('kumiai/'))
      throw DeviceErrors.create('PROTOCOL_RESERVED', { message: `Reserved protocol: ${name}` })
  }
  checkTunnelDefinitions(params.tunnels ?? {})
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
          void Promise.resolve(listener(copyDeviceEvent(event))).catch((error) => {
            params.logger?.warn('Device listener failed', { error })
          })
        } catch (error) {
          params.logger?.warn('Device listener failed', { error })
        }
      }),
  }
  const registry = createDeviceGroupRegistry({
    ...params,
    onHubChange: (change): void => load.hubChanged(change),
    onUnconfirmedWrite: (groupID): void => {
      if (runtimes.has(groupID)) mover.wake(groupID)
    },
    onReloadFailed: (groupID, error): void => {
      params.logger?.error('Group state reload failed', { groupID, error })
      const runtime = runtimes.get(groupID)
      if (runtime != null) void fail(groupID, runtime, error)
    },
    hooks: {
      joined: async (tx, event) => {
        joining.add(event.snapshot.groupID)
        try {
          await params.hooks?.joined?.(tx, structuredClone(event))
        } finally {
          joining.delete(event.snapshot.groupID)
        }
        storage.onCommit(tx, () => {
          emitter.fire('groupJoined', event)
          if (event.cause === 'rejoin') load.prunePresence(event.snapshot.groupID)
        })
      },
      stateChanged: async (tx, change) => {
        if (change.added.length > 0)
          await (await storage.device(tx)).presence.deleteAnnouncement({
            groupID: change.after.groupID,
            memberDID: normalizeDID(params.identity.id),
          })
        await params.hooks?.stateChanged?.(tx, structuredClone(change))
        storage.onCommit(tx, () => {
          emitter.fire('stateChanged', change)
          if (change.removed.length > 0) load.prunePresence(change.after.groupID)
          if (change.added.length > 0) runtimes.get(change.after.groupID)?.presence?.trigger()
          if (change.selfRemoved) {
            load.update(change.after.groupID, { status: 'removed', hubChange: null })
            mover.drop(
              change.after.groupID,
              DeviceErrors.create('GROUP_REMOVED', { message: 'Group is not active' }),
            )
            failures.delete(change.after.groupID)
            emitter.fire('groupLeft', { groupID: change.after.groupID })
            emitter.fire('outboxCleared', { groupID: change.after.groupID })
            void runtimes
              .get(change.after.groupID)
              ?.stop(
                DeviceErrors.create('GROUP_REMOVED', { message: 'Group is no longer active' }),
                {
                  refusal: DeviceErrors.create('GROUP_NOT_ACTIVE', {
                    message: 'Group is no longer active',
                  }),
                },
              )
              .catch((error) => {
                params.logger?.warn('Removed group shutdown failed', { error })
              })
          }
        })
      },
    },
  })
  const presenceRecords = createPresenceRecords({
    storage,
    did: normalizeDID(params.identity.id),
    members: async (groupID) =>
      (await registry.snapshot(groupID)).members.map((member) => member.id),
    emit: (event) => emitter.fire('presenceChanged', event),
    run: (fn) => work.run(fn),
  })
  const localPresence = createLocalPresence({
    storage,
    did: normalizeDID(params.identity.id),
    now: () => params.runtime.now(),
    logger: params.logger,
    changed: () => {
      for (const runtime of runtimes.values()) runtime.presence?.trigger()
    },
  })
  const terminalRuntimes = new WeakSet<GroupRuntime<Protocols>>()
  const fail = async (groupID: string, runtime: GroupRuntime<Protocols>, error: unknown) => {
    if (work.signal.aborted || runtimes.get(groupID) !== runtime || terminalRuntimes.has(runtime))
      return
    let active = true
    try {
      active = (await (await storage.device(storage.base)).groups.get(groupID))?.status === 'active'
    } catch (error) {
      params.logger?.warn('Group status read failed', { groupID, error })
    }
    if (
      work.signal.aborted ||
      !active ||
      runtimes.get(groupID) !== runtime ||
      terminalRuntimes.has(runtime)
    )
      return
    terminalRuntimes.add(runtime)
    failures.set(groupID, error)
    emitter.fire('groupFailed', { groupID, error })
    try {
      await runtime.stop(error)
    } catch (error) {
      params.logger?.warn('Group shutdown failed', { groupID, error })
    }
  }
  const broken = new WeakSet<GroupRuntime<Protocols>>()
  const interrupt = async (groupID: string, runtime: GroupRuntime<Protocols>, error: unknown) => {
    if (!runtime.status().closed) return await fail(groupID, runtime, error)
    broken.add(runtime)
    params.logger?.warn('Old hub failed while the group moves', { groupID, error })
  }
  const hubs = createDeviceHubConnections(
    { ...params, onHubIdentityChanged: (change) => emitter.fire('securityNotice', change) },
    async (hubURL, error) => {
      if (work.signal.aborted) return
      await Promise.all(
        [...views]
          .filter(([, view]) => view.hubURL === hubURL)
          .map(async ([groupID]) => {
            const runtime = runtimes.get(groupID)
            if (runtime != null) await interrupt(groupID, runtime, error)
          }),
      )
    },
  )
  let disposing: Promise<void> | undefined
  const start = (groupID: string, runtime: GroupRuntime<Protocols>) => {
    return work
      .run(async () => {
        try {
          await runtime.start()
          if (runtimes.get(groupID) === runtime && !terminalRuntimes.has(runtime))
            failures.delete(groupID)
        } catch (error) {
          if (
            work.signal.aborted ||
            terminalRuntimes.has(runtime) ||
            runtimes.get(groupID) !== runtime
          )
            return
          if (load.readsOldHub(groupID)) await interrupt(groupID, runtime, error)
          else await fail(groupID, runtime, error)
        }
      })
      .catch(() => {})
  }
  const restarts = new Map<string, RestartGroup>()
  const commits = new Map<string, DeviceGroupCommits>()
  const controls = createKeyedQueue<string>()
  const control = <T>(groupID: string, fn: () => Promise<T>): Promise<T> => {
    return controls.run(groupID, async () => {
      work.signal.throwIfAborted()
      return fn()
    })
  }
  const forget = (groupID: string) =>
    work.run(() =>
      control(groupID, async () => {
        const saved = await (await storage.device(storage.base)).groups.get(groupID)
        if (saved == null || saved.status === 'forgotten') throw new GroupForgottenError()
        try {
          await runtimes.get(groupID)?.stop(new GroupForgottenError({ interrupted: true }), {
            refusal: new GroupForgottenError(),
          })
        } catch (error) {
          params.logger?.warn('Group shutdown failed before forgetting', { groupID, error })
        }
        work.signal.throwIfAborted()
        const erase = registry.withTransaction(storage.base, async (tx) => {
          const records = (await storage.device(tx)).groups
          const record = await records.get(groupID)
          if (record == null) throw new GroupForgottenError()
          await storage.clearMembership(tx, groupID)
          await registry.registry.deleteHandle({ groupID, scope: tx })
          if (
            !(await records.replace({
              ...record,
              status: 'forgotten',
              receipts: [],
              installedPublishID: null,
              hubChange: null,
            }))
          )
            throw new GroupRecordConflictError(groupID)
          await params.hooks?.forgotten?.(tx, groupID)
          storage.onCommit(tx, () => {
            load.update(groupID, { status: 'forgotten', hubChange: null })
            mover.drop(groupID, new GroupForgottenError({ interrupted: true }))
            views.delete(groupID)
            failures.delete(groupID)
            runtimes.delete(groupID)
            restarts.delete(groupID)
            commits.delete(groupID)
          })
        })
        try {
          await erase
        } catch (error) {
          try {
            if (!work.signal.aborted) await restarts.get(groupID)?.()
          } catch (restartError) {
            params.logger?.warn('Group restart failed', { groupID, error: restartError })
          }
          throw error
        }
      }),
    )
  const stop = (runtime: GroupRuntime<Protocols>, error: Error, options: StopRuntimeOptions) => {
    terminalRuntimes.add(runtime)
    return runtime.stop(error, options)
  }
  const emit = <Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]) =>
    emitter.fire(name, event)
  const update = (groupID: string, changes: Partial<GroupRecord>) => load.update(groupID, changes)
  const hubSwitch = createHubSwitch({
    device: params,
    hubs,
    work,
    restarts,
    emit,
    update,
    stop,
    failed: (groupID, error) => {
      failures.set(groupID, error)
      load.update(groupID, {})
      emitter.fire('groupFailed', { groupID, error })
    },
  })
  const mover = createHubMover({
    device: params,
    hubs: hubSwitch,
    work,
    control,
    canonical: hubs.canonical,
    commits,
    runtimes,
    isBroken: (groupID, runtime) =>
      failures.has(groupID) || broken.has(runtime) || runtime.status().stopped,
    update,
    notify: (groupID) => load.notify(groupID),
    refresh: (record) => load.refresh(record),
    stop,
  })
  const setHub = createDeviceHubChange({
    device: params,
    registry,
    hubs: { ...hubSwitch, during: hubs.during },
    canonical: hubs.canonical,
    mover,
    work,
    control,
    commits,
    runtimes,
  })
  const load = createDeviceGroupLoader({
    params,
    presenceRecords,
    localPresence,
    registry,
    hubs,
    mover,
    tunnelSlots: createDeviceTunnelSlots({ now: () => params.runtime.monotonicNow() }),
    work,
    emit,
    start,
    fail,
    interrupt,
    runtimes,
    views,
    restarts,
    failures,
    commits,
    forget,
    setHub,
  })
  const stopDecrypt = registry.registry.onDecryptFailure((event) => load.decryptFailure(event))
  const stopMismatch = registry.registry.onStateMismatch(({ groupID }) =>
    load.report(groupID, 'stateMismatch'),
  )
  const stopDisplaced = registry.registry.onHandleDisplaced((groupID) =>
    runtimes.get(groupID)?.tunnels?.displaced(),
  )
  const stopEpoch = registry.registry.onEpochChanged((groupID, _epoch, _members, changes) => {
    const runtime = runtimes.get(groupID)
    runtime?.tunnels?.epochChanged(changes)
    runtime?.recovery?.epochChanged()
    load.epochChanged(groupID)
    if (runtime?.recovery?.state().recovery === 'stranded') runtime.reconcile()
  })
  const create = createDeviceGroupCreator({
    params,
    registry,
    hubs,
    work,
    onStatus: (event) => emitter.fire('hubStatus', event),
  })
  const joins = createDeviceJoins({
    device: params,
    signal: work.signal,
    registry,
    rejoin: (groupID, install) =>
      control(groupID, async () => {
        try {
          await runtimes
            .get(groupID)
            ?.stop(
              DeviceErrors.create('GROUP_REJOIN_INTERRUPTED', { message: 'Group is rejoining' }),
              {
                refusal: DeviceErrors.create('GROUP_REJOINING', { message: 'Group is rejoining' }),
              },
            )
        } catch (error) {
          params.logger?.warn('Group shutdown failed before rejoining', { groupID, error })
        }
        try {
          work.signal.throwIfAborted()
          const before = await (await storage.device(storage.base)).groups.get(groupID)
          const installed = await install()
          if (before != null && installed.membership !== before.membership) {
            mover.drop(
              groupID,
              DeviceErrors.create('GROUP_REJOIN_INTERRUPTED', { message: 'Group is rejoining' }),
            )
            if (installed.hubChange != null) mover.wake(groupID)
          }
          return installed
        } finally {
          if (!work.signal.aborted) await restarts.get(groupID)?.()
        }
      }),
  })
  const prepareRestarts = () => {
    const pending = [...failures.keys()].map((groupID) => ({
      groupID,
      runtime: runtimes.get(groupID),
      restart: restarts.get(groupID),
    }))
    return async () => {
      await Promise.all(
        pending.map(async ({ groupID, runtime, restart }) => {
          work.signal.throwIfAborted()
          if (!failures.has(groupID) || runtimes.get(groupID) !== runtime || restart == null) return
          try {
            await control(groupID, async () => {
              if (failures.has(groupID) && runtimes.get(groupID) === runtime) await restart()
            })
          } catch (error) {
            if (work.signal.aborted) throw error
            params.logger?.warn('Group restart failed', { groupID, error })
          }
        }),
      )
    }
  }
  const creating = new Set<string>()
  let changing: Promise<void> | undefined
  let changeAgain = false
  let retrying: Promise<void> | undefined
  const joinQueue = createMutex()
  const device: Device<Protocols> = {
    did: normalizeDID(params.identity.id),
    setPresence: (profile) => work.run(() => localPresence.set(profile)),
    refreshTunnels: () =>
      work.run(async () => {
        await Promise.all([...runtimes.values()].map((runtime) => runtime.tunnels?.refresh()))
      }),
    events,
    groups: () => [...views.values()],
    group: (groupID) => views.get(groupID),
    failedGroups: () => [...failures].map(([groupID, error]) => ({ groupID, error })),
    createGroup: (input = {}) =>
      work.run(async () => {
        const { groupID } = input
        const user = {}
        if (groupID != null) {
          if (creating.has(groupID)) throw new GroupRecordConflictError(groupID)
          creating.add(groupID)
        }
        try {
          if (
            groupID != null &&
            (await (await storage.device(storage.base)).groups.get(groupID)) != null
          )
            throw new GroupRecordConflictError(groupID)
          const record = await create(input, user)
          work.signal.throwIfAborted()
          return await load(record)
        } finally {
          hubs.setUses(user, [])
          if (groupID != null) creating.delete(groupID)
        }
      }),
    prepareJoin: () => work.run(() => joins.prepare()),
    cancelJoin: (requestID) => work.run(() => joins.cancel(requestID)),
    readInvite: (invite) => work.run(() => joins.read(invite)),
    join: (invite) =>
      work.run(() => {
        return joinQueue.run(async () => {
          work.signal.throwIfAborted()
          const record = await joins.join(invite)
          work.signal.throwIfAborted()
          return views.get(record.groupID) ?? (await load(record))
        })
      }),
    forget,
    networkChanged: () => {
      if (work.signal.aborted) return Promise.resolve()
      if (changing != null) {
        changeAgain = true
        return changing
      }
      const limit = new AbortController()
      const timer = setTimeout(() => limit.abort(), 5000)
      const signal = AbortSignal.any([work.signal, limit.signal])
      changing = (async () => {
        for (let round = 0; round < 2; round++) {
          changeAgain = false
          const checked = hubs.networkChanged(signal)
          mover.retry()
          await raceSignal(checked, signal)
          if (signal.aborted) return
          void work.run(prepareRestarts()).catch((error) => {
            if (!work.signal.aborted) params.logger?.warn('Network restart failed', { error })
          })
          if (!changeAgain) return
        }
      })()
        .catch(() => {})
        .finally(() => {
          clearTimeout(timer)
          changing = undefined
          if (changeAgain) void device.networkChanged()
        })
      return changing
    },
    retryHubs: () =>
      work.run(async () => {
        retrying ??= raceSignal(
          (async () => {
            const restart = prepareRestarts()
            const retried = hubs.retry()
            mover.retry()
            await retried
            await restart()
          })(),
          work.signal,
        ).finally(() => {
          retrying = undefined
        })
        await retrying
      }),
    dispose: () => {
      stopDecrypt()
      stopMismatch()
      stopEpoch()
      stopDisplaced()
      work.close()
      disposing ??= Promise.resolve().then(async () => {
        const errors: Array<unknown> = []
        const stop = async (runtime: GroupRuntime<Protocols>) => {
          try {
            await runtime.stop(new DeviceDisposedError())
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
        if (errors.length > 0) throw new ShutdownError('Device shutdown failed', errors)
      })
      return disposing
    },
  }
  try {
    const store = await storage.device(storage.base)
    const owner = await store.claimOwner(device.did)
    if (normalizeDID(owner) !== device.did)
      throw DeviceErrors.create('STORAGE_OWNER_MISMATCH', {
        message: 'Device storage belongs to another identity',
      })
    const savedPresence = await store.presence.getLocal()
    await localPresence.set(params.presence ?? savedPresence.profile)
    const records = (await store.groups.list()).filter((record) => record.status !== 'forgotten')
    for (let index = 0; index < records.length; index += 4) {
      await Promise.all(
        records.slice(index, index + 4).map(async (record) => {
          try {
            await load(record, false)
          } catch (error) {
            if (record.status !== 'active') return
            failures.set(record.groupID, error)
            emitter.fire('groupFailed', { groupID: record.groupID, error })
          }
        }),
      )
    }
    for (const record of records) {
      const runtime = runtimes.get(record.groupID)
      if (runtime != null && record.status === 'active' && !failures.has(record.groupID))
        start(record.groupID, runtime)
      if (record.status === 'active' && record.hubChange != null) mover.wake(record.groupID)
    }
    return device
  } catch (error) {
    await device.dispose()
    throw error
  }
}
