import { normalizeDID } from '@kokuin/token'

import type { DeviceGroupCommits } from './commits.js'
import type { CreateDeviceParams, DeviceEventMap, DeviceProtocols } from './device-types.js'
import {
  GroupRecordConflictError,
  HubChangingError,
  HubStoreMismatchError,
  HubUnavailableError,
} from './errors.js'
import type { GroupRuntime } from './group-runtime.js'
import type { DeviceHubConnections } from './hub-connections.js'
import { sameHubChange } from './hub-move-record.js'
import type { GroupRecord, HubChange, LogSource } from './records.js'
import type { TaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'

export type HubSwitchParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  hubs: DeviceHubConnections
  work: TaskScope
  restarts: Map<string, () => Promise<void>>
  emit<Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]): void
  update(groupID: string, changes: Partial<GroupRecord>): void
  stop(runtime: GroupRuntime<Protocols>, error: Error): Promise<void>
  failed(groupID: string, error: unknown): void
}
export type CheckHubParams = {
  groupID: string
  hubURL: string
  expected?: Pick<HubChange, 'hubStoreID' | 'serverDID'>
  signal?: AbortSignal
}
export type CheckedHub = { source: LogSource; serverDID: string }
export type SwitchGroupParams<TScope, Protocols extends DeviceProtocols> = {
  runtime: GroupRuntime<Protocols>
  commits: DeviceGroupCommits
  expected: GroupRecord
  hubURL: string
  source: LogSource
  interrupt?: { error: Error; now: boolean }
  verify?(tx: TScope): Promise<void>
  onSwitched?(): void
}
export type HubSwitch<TScope, Protocols extends DeviceProtocols> = {
  checkHub(params: CheckHubParams): Promise<CheckedHub>
  switchGroup(params: SwitchGroupParams<TScope, Protocols>): Promise<void>
  restart(groupID: string): Promise<void>
}

export function createHubSwitch<TScope, Protocols extends DeviceProtocols>({
  device,
  hubs,
  work,
  restarts,
  emit,
  update,
  stop,
  failed,
}: HubSwitchParams<TScope, Protocols>): HubSwitch<TScope, Protocols> {
  const { storage } = device
  const switchSource = ({
    expected,
    hubURL,
    source,
    verify,
    onSwitched,
  }: SwitchGroupParams<TScope, Protocols>) =>
    storage.withTransaction(storage.base, async (tx) => {
      const { groupID } = expected
      const store = await storage.device(tx)
      const record = await store.groups.get(groupID)
      if (
        record == null ||
        record.status !== 'active' ||
        record.anchored ||
        record.designatedHubURL !== expected.designatedHubURL ||
        record.membership !== expected.membership ||
        !sameHubChange(record.hubChange, expected.hubChange)
      )
        throw new GroupRecordConflictError(groupID)
      await verify?.(tx)
      if (record.source?.hubStoreID !== source.hubStoreID) {
        const ports = await storage.group(tx, groupID)
        if (
          (await ports.commitJournal.get()) != null ||
          (await ports.recoveryJournal.get()) != null
        )
          throw new GroupRecordConflictError(groupID)
        await storage.detachSource(tx, groupID)
        await store.presence.deleteAnnouncement({
          groupID,
          memberDID: normalizeDID(device.identity.id),
        })
      }
      const changes = {
        designatedHubURL: hubURL,
        source,
        hubServerDIDHint: (await store.hubs.getServerDID(hubURL)) ?? undefined,
        hubChange: null,
      }
      if (!(await store.groups.replace({ ...record, ...changes })))
        throw new GroupRecordConflictError(groupID)
      storage.onCommit(tx, () => {
        update(groupID, { ...changes, revision: record.revision + 1 })
        onSwitched?.()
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
  return {
    restart,
    checkHub: ({ groupID, hubURL, expected, signal: caller = work.signal }) => {
      const limit = new AbortController()
      const signal = AbortSignal.any([work.signal, caller, limit.signal])
      return withTimeout({
        work: (async () => {
          const hub = await hubs.acquire({
            hubURL,
            ...(expected == null ? { resolveDID: true } : { hint: expected.serverDID }),
            signal,
            onStatus: (status) => emit('hubStatus', { hubURL, status }),
          })
          const source = await hubs.source(hubURL, hub, signal)
          signal.throwIfAborted()
          const serverDID = hub.chain?.audience
          if (serverDID == null) throw new Error(`Hub ${hubURL} has no authenticated identity`)
          if (expected != null) {
            if (normalizeDID(serverDID) !== normalizeDID(expected.serverDID))
              throw new Error(`Hub identity differs from the one in the group: ${hubURL}`)
            if (source.hubStoreID !== expected.hubStoreID) throw new HubStoreMismatchError(groupID)
          }
          await hubs.confirm(hubURL)
          return { source, serverDID }
        })(),
        delay: 30_000,
        signal: AbortSignal.any([work.signal, caller]),
        error: () => {
          const error = new HubUnavailableError(hubURL)
          limit.abort(error)
          return error
        },
      })
    },
    switchGroup: async (params) => {
      const { runtime, commits, expected, interrupt } = params
      const { groupID } = expected
      const sends = commits.refuseSends(new HubChangingError(groupID))
      try {
        let reason: Error =
          interrupt?.now === true ? interrupt.error : new HubChangingError(groupID)
        try {
          await withTimeout({
            work: sends.settled,
            delay: 30_000,
            signal: work.signal,
            error: () => new Error('Group messages are still being sent'),
          })
        } catch (error) {
          if (interrupt == null || work.signal.aborted) throw error
          reason = interrupt.error
        }
        try {
          await stop(runtime, reason)
          work.signal.throwIfAborted()
          await switchSource(params)
        } finally {
          await restart(groupID)
        }
      } finally {
        sends.release()
      }
    },
  }
}
