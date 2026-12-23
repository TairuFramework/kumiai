import { normalizeDID } from '@kokuin/token'

import type { DeviceGroupCommits } from './commits.js'
import type { CreateDeviceParams, DeviceEventMap, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import {
  AnchoredHubChangeError,
  GroupForgottenError,
  GroupRecordConflictError,
  HubChangeUnsupportedError,
  HubChangingError,
  HubUnavailableError,
} from './errors.js'
import type { DeviceGroupRegistry } from './group-registry.js'
import type { GroupRuntime, StopRuntimeOptions } from './group-runtime.js'
import type { DeviceHubConnections } from './hub-connections.js'
import type { GroupRecord, LogSource } from './records.js'
import type { TaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'

export type DeviceHubChangeParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  registry: DeviceGroupRegistry<TScope>
  hubs: DeviceHubConnections
  work: TaskScope
  control<TValue>(groupID: string, fn: () => Promise<TValue>): Promise<TValue>
  commits: Map<string, DeviceGroupCommits>
  runtimes: Map<string, GroupRuntime<Protocols>>
  restarts: Map<string, () => Promise<void>>
  emit<Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]): void
  update(groupID: string, changes: Partial<GroupRecord>): void
  stop(runtime: GroupRuntime<Protocols>, error: Error, options: StopRuntimeOptions): Promise<void>
  failed(groupID: string, error: unknown): void
}
type HubTarget = { groupID: string; hubURL: string }
type SwitchSourceParams = HubTarget & { source: LogSource; membership: number }

export function createDeviceHubChange<TScope, Protocols extends DeviceProtocols>({
  device,
  registry,
  hubs,
  work,
  control,
  commits,
  runtimes,
  restarts,
  emit,
  update,
  stop,
  failed,
}: DeviceHubChangeParams<TScope, Protocols>) {
  const { storage } = device
  const did = normalizeDID(device.identity.id)
  const isAlone = (members: Array<{ id: string }>) =>
    members.length === 1 && members.every((member) => normalizeDID(member.id) === did)
  const readChangeable = async ({ groupID, hubURL }: HubTarget): Promise<GroupRecord | null> => {
    const record = await (await storage.device(storage.base)).groups.get(groupID)
    if (record == null || record.status === 'forgotten') throw new GroupForgottenError()
    if (record.status !== 'active')
      throw DeviceErrors.create('GROUP_NOT_ACTIVE', { message: 'Group is not active' })
    if (record.anchored) throw new AnchoredHubChangeError(groupID)
    if (record.designatedHubURL === hubURL) return null
    if (record.designatedHubURL != null) throw new HubChangeUnsupportedError(groupID)
    return record
  }
  const checkHub = (hubURL: string): Promise<LogSource> => {
    const limit = new AbortController()
    const signal = AbortSignal.any([work.signal, limit.signal])
    return withTimeout({
      work: (async () => {
        const hub = await hubs.acquire({
          hubURL,
          resolveDID: true,
          signal,
          onStatus: (status) => emit('hubStatus', { hubURL, status }),
        })
        const source = await hubs.source(hubURL, hub, signal)
        signal.throwIfAborted()
        await hubs.confirm(hubURL)
        return source
      })(),
      delay: 30_000,
      signal: work.signal,
      error: () => {
        const error = new HubUnavailableError(hubURL)
        limit.abort(error)
        return error
      },
    })
  }
  const switchSource = ({ groupID, hubURL, source, membership }: SwitchSourceParams) =>
    storage.withTransaction(storage.base, async (tx) => {
      const store = await storage.device(tx)
      const record = await store.groups.get(groupID)
      if (
        record == null ||
        record.status !== 'active' ||
        record.anchored ||
        record.designatedHubURL != null ||
        record.membership !== membership ||
        (await (await storage.group(tx, groupID)).commitJournal.get()) != null
      )
        throw new GroupRecordConflictError(groupID)
      const alone = await registry.registry.readHandle({
        groupID,
        scope: tx,
        fn: (handle) => isAlone(handle.listMembers()),
      })
      if (!alone) throw new HubChangeUnsupportedError(groupID)
      const changes = {
        designatedHubURL: hubURL,
        source,
        hubServerDIDHint: (await store.hubs.getServerDID(hubURL)) ?? undefined,
      }
      await storage.detachSource(tx, groupID)
      if (!(await store.groups.replace({ ...record, ...changes })))
        throw new GroupRecordConflictError(groupID)
      storage.onCommit(tx, () => {
        update(groupID, changes)
        emit('hubChanged', { groupID, previousURL: record.designatedHubURL, hubURL })
      })
    })
  const restart = async (groupID: string) => {
    if (work.signal.aborted) return
    try {
      await restarts.get(groupID)?.()
    } catch (error) {
      if (work.signal.aborted) return
      try {
        failed(groupID, error)
      } catch {}
      try {
        device.logger?.warn('Group restart failed', { groupID, error })
      } catch {}
    }
  }
  return (groupID: string, hub: string): Promise<void> =>
    work.run(async () => {
      const hubURL = hubs.canonical(hub)
      if ((await readChangeable({ groupID, hubURL })) == null) return
      const source = await checkHub(hubURL)
      await control(groupID, async () => {
        const record = await readChangeable({ groupID, hubURL })
        if (record == null) return
        const runtime = runtimes.get(groupID)
        const groupCommits = commits.get(groupID)
        if (runtime == null || groupCommits == null)
          throw DeviceErrors.create('GROUP_NOT_ACTIVE', { message: 'Group is not active' })
        if (!isAlone((await registry.snapshot(groupID)).members))
          throw new HubChangeUnsupportedError(groupID)
        const release = groupCommits.hold(new HubChangingError(groupID))
        let sends: ReturnType<DeviceGroupCommits['refuseSends']> | undefined
        try {
          await runtime.run((peer) => groupCommits.replay(peer))
          sends = groupCommits.refuseSends(new HubChangingError(groupID))
          await withTimeout({
            work: sends.settled,
            delay: 30_000,
            signal: work.signal,
            error: () =>
              DeviceErrors.create('GROUP_SENDS_PENDING', {
                message: 'Group messages are still being sent',
              }),
          })
          try {
            await stop(runtime, new HubChangingError(groupID, { interrupted: true }), {
              refusal: new HubChangingError(groupID),
            })
            work.signal.throwIfAborted()
            await switchSource({ groupID, hubURL, source, membership: record.membership })
          } finally {
            await restart(groupID)
          }
        } finally {
          sends?.release()
          release()
        }
      })
    })
}
