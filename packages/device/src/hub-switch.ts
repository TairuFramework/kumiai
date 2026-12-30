import { normalizeDID } from '@kokuin/token'

import type { DeviceGroupCommits } from './commits.js'
import { isCreatorManaged } from './creator-managed.js'
import type { CreateDeviceParams, DeviceEventMap, DeviceProtocols } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import {
  GroupRecordConflictError,
  HubChangingError,
  HubStoreMismatchError,
  HubUnavailableError,
} from './errors.js'
import type { GroupRuntime, StopGroupRuntimeParams } from './group-runtime.js'
import type { DeviceHubConnections } from './hub-connections.js'
import { sameHubChange } from './hub-move-record.js'
import { moveCursor } from './proven-state.js'
import type { GroupRecord, HubChange, LogSource } from './records.js'
import type { TaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'

export type RestartGroup = (release?: () => void) => Promise<void>
export type HubSwitchParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  hubs: DeviceHubConnections
  work: TaskScope
  restarts: Map<string, RestartGroup>
  emit<Name extends keyof DeviceEventMap>(name: Name, event: DeviceEventMap[Name]): void
  update(groupID: string, changes: Partial<GroupRecord>): void
  stop(params: StopGroupRuntimeParams<Protocols>): Promise<void>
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
  reason: Error
  expected: GroupRecord
  hubURL: string
  source: LogSource
  release(): void
  verify?(tx: TScope): Promise<void>
}
type MovedCursorParams<TScope> = { tx: TScope; groupID: string; logSource: string }
export type RefuseSendsParams = {
  groupID: string
  commits: DeviceGroupCommits
  interrupt?: { error: Error; now: boolean }
  signal?: AbortSignal
}
export type RefusedSends = { reason: Error; release: () => void }
export type HubSwitch<TScope, Protocols extends DeviceProtocols> = {
  checkHub(params: CheckHubParams): Promise<CheckedHub>
  refuseSends(params: RefuseSendsParams): Promise<RefusedSends>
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
  const readMovedCursor = async ({ tx, groupID, logSource }: MovedCursorParams<TScope>) => {
    const handleStore = await storage.store(tx)
    const row = await handleStore.get(groupID)
    if (row == null || row.deleted)
      throw DeviceErrors.create('GROUP_HANDLE_MISSING', { message: 'Group state missing' })
    const groupStore = await storage.group(tx, groupID)
    const cursor = await groupStore.appOutbox.getCommitCursor()
    return moveCursor({ cursor, epoch: Number(row.serialized.epoch), logSource })
  }
  const switchSource = ({
    expected,
    hubURL,
    source,
    verify,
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
        const mayMissCommits = isCreatorManaged(record) && record.designatedHubURL != null
        const cursor = mayMissCommits
          ? await readMovedCursor({ tx, groupID, logSource: source.logSource })
          : null
        await storage.detachSource(tx, groupID)
        if (cursor != null) await ports.appOutbox.putCommitCursor(cursor)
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
      storage.onCommit(tx, () => update(groupID, { ...changes, revision: record.revision + 1 }))
    })
  const readSwitched = async ({
    expected,
    hubURL,
    source,
  }: SwitchGroupParams<TScope, Protocols>): Promise<GroupRecord | null> => {
    const deviceStore = await storage.device(storage.base)
    const record = await deviceStore.groups.get(expected.groupID)
    return record?.status === 'active' &&
      record.revision > expected.revision &&
      record.membership === expected.membership &&
      record.designatedHubURL === hubURL &&
      record.source?.hubStoreID === source.hubStoreID &&
      record.hubChange == null
      ? record
      : null
  }
  const restart = async (groupID: string, release?: () => void) => {
    if (work.signal.aborted) return
    try {
      await restarts.get(groupID)?.(release)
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
        work: hubs.during(hubURL, async (user) => {
          const hub = await hubs.acquire({
            user,
            hubURL,
            ...(expected == null ? { resolveDID: true } : { hint: expected.serverDID }),
            signal,
            onStatus: (status) => emit('hubStatus', { hubURL, status }),
          })
          const source = await hubs.source({ hubURL, lease: hub, signal })
          signal.throwIfAborted()
          const serverDID = hub.chain?.audience
          if (serverDID == null)
            throw DeviceErrors.create('HUB_IDENTITY_MISSING', {
              message: `Hub ${hubURL} has no authenticated identity`,
            })
          if (expected != null) {
            if (normalizeDID(serverDID) !== normalizeDID(expected.serverDID))
              throw DeviceErrors.create('HUB_IDENTITY_MISMATCH', {
                message: `Hub identity differs from the one in the group: ${hubURL}`,
              })
            if (source.hubStoreID !== expected.hubStoreID) throw new HubStoreMismatchError(groupID)
          }
          await hubs.confirm(hubURL)
          return { source, serverDID }
        }),
        delay: 30_000,
        signal: AbortSignal.any([work.signal, caller]),
        error: () => {
          const error = new HubUnavailableError(hubURL)
          limit.abort(error)
          return error
        },
      })
    },
    refuseSends: async ({ groupID, commits, interrupt, signal = work.signal }) => {
      const sends = commits.refuseSends(new HubChangingError(groupID))
      let reason: Error =
        interrupt?.now === true
          ? interrupt.error
          : new HubChangingError(groupID, { interrupted: true })
      try {
        await withTimeout({
          work: sends.settled,
          delay: 30_000,
          signal,
          error: () =>
            DeviceErrors.create('GROUP_SENDS_PENDING', {
              message: 'Group messages are still being sent',
            }),
        })
      } catch (error) {
        if (interrupt == null || signal.aborted) {
          sends.release()
          throw error
        }
        reason = interrupt.error
      }
      return { reason, release: sends.release }
    },
    switchGroup: async (params) => {
      try {
        await stop({
          runtime: params.runtime,
          error: params.reason,
          refusal: new HubChangingError(params.expected.groupID),
        })
        work.signal.throwIfAborted()
        try {
          await switchSource(params)
        } catch (error) {
          const switched = await readSwitched(params).catch(() => null)
          if (switched == null) throw error
          update(params.expected.groupID, switched)
        }
      } finally {
        await restart(params.expected.groupID, params.release)
      }
    },
  }
}
