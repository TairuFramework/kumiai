import type { CryptoProvider } from '@kokuin/crypto'
import type { GroupHandle } from '@kumiai/mls'
import { encodeGroupAnchor, readHubAnchorKeys } from '@kumiai/mls'
import {
  createRegistryHandleAccess,
  GroupHandleRegistry,
  type GroupStateHooks,
  type GroupStatePrecondition,
  type HandleAccess,
  type HandleCallOptions,
  retainsKnownEffects,
} from '@kumiai/mls-rpc'
import { equalBytes } from '@sozai/bytes'
import type { Runtime } from '@sozai/runtime'

import type { DeviceControllerChains } from './device-types.js'
import { AnchorMismatchError, GroupRecordConflictError, HubStoreMismatchError } from './errors.js'
import { settlementHook } from './hook-errors.js'
import { type HubMoveCause, nextHubChange, sameHubChange } from './hub-move-record.js'
import { createHubAddresses, type HubAddresses } from './hub-url.js'
import type { GroupRecord, HubChange } from './records.js'
import {
  compareSnapshots,
  type GroupSnapshot,
  type SnapshotChange,
  snapshotOf,
} from './snapshot.js'
import type { DeviceStorage } from './storage.js'

export type StateChangeCause = 'ownCommit' | 'remoteCommit' | 'recovery' | 'ledgerBootstrap'
export type StateChange = SnapshotChange & {
  controllerChains?: DeviceControllerChains
  cause: StateChangeCause
  before: GroupSnapshot
  after: GroupSnapshot
  appData?: Uint8Array
  publishID?: string
}
export type RegistryDeviceHooks<TScope> = {
  stateChanged?(tx: TScope, change: StateChange): Promise<void>
  joined?(
    tx: TScope,
    group: { cause: 'create' | 'join' | 'rejoin'; snapshot: GroupSnapshot; appData?: Uint8Array },
  ): Promise<void>
}
export type DeviceGroupRegistryParams<TScope> = {
  storage: DeviceStorage<TScope>
  runtime: Runtime
  crypto?: CryptoProvider
  hooks?: RegistryDeviceHooks<TScope>
  addresses?: Pick<HubAddresses, 'canonical'>
  onHubChange?(change: SavedHubChange): void
}
export type SavedHubChange = { groupID: string; hubChange: HubChange | null; revision: number }
export type InstallGroupParams<TScope> = {
  groupID: string
  handle: GroupHandle
  scope?: TScope
  hubStoreID?: string | null
  guard?: (live: GroupHandle) => void | Promise<void>
  precondition?: GroupStatePrecondition<TScope>
}
export type AdoptOwnParams<TScope> = InstallGroupParams<TScope> & {
  publishID: string
  appData?: Uint8Array
}
export type SeedDeviceGroupParams<TScope> = InstallGroupParams<TScope> & {
  cause: 'create' | 'join' | 'rejoin'
  appData?: Uint8Array
}
export type JournalledCandidate = {
  handle: GroupHandle
  appData?: Uint8Array
  controllerChains?: DeviceControllerChains
}
export type AdoptJournalledParams<TScope> = {
  groupID: string
  blob: Uint8Array
  restore(
    blob: Uint8Array,
    tx: TScope,
    chains?: DeviceControllerChains,
  ): Promise<JournalledCandidate>
}
export type DeviceHandleAccessOptions<TScope> = HandleCallOptions & {
  precondition?: (next: GroupHandle) => GroupStatePrecondition<TScope> | undefined
}
export type DeviceHandleAccess = HandleAccess & {
  controllerChains(chains: DeviceControllerChains): void
}
export type DeviceGroupRegistry<TScope> = {
  registry: GroupHandleRegistry<TScope>
  stateHooks: GroupStateHooks<TScope>
  access(groupID: string, options?: DeviceHandleAccessOptions<TScope>): DeviceHandleAccess
  snapshot(groupID: string): Promise<GroupSnapshot>
  seed(params: SeedDeviceGroupParams<TScope>): Promise<void>
  adoptOwn(params: AdoptOwnParams<TScope>): Promise<void>
  adoptJournalled(params: AdoptJournalledParams<TScope>): Promise<void>
  replaceRecovery(params: InstallGroupParams<TScope>): Promise<void>
}
type ValidateGroupParams<TScope> = { tx: TScope; handle: GroupHandle; hubStoreID?: string | null }
type InstallWithOriginParams<TScope> = {
  input: InstallGroupParams<TScope>
  source: InstallOrigin
  publishID?: string
}
type SetInstallOriginParams<TScope> = { tx: TScope; groupID: string; value: InstallOrigin }
type CompareInstallParams<TScope> = { tx: TScope; handle: GroupHandle; seed: boolean }
type CommittedState = { snapshot: GroupSnapshot; complete: boolean }
type SaveMoveParams<TScope> = {
  tx: TScope
  record: GroupRecord
  entry: GroupSnapshot['hub']
  previous: GroupSnapshot['hub']
  cause: HubMoveCause
}
type InstallOrigin = {
  cause: StateChangeCause
  appData?: Uint8Array
  publishID?: string
  controllerChains?: DeviceControllerChains
}

export function createDeviceGroupRegistry<TScope>(
  params: DeviceGroupRegistryParams<TScope>,
): DeviceGroupRegistry<TScope> {
  const { storage } = params
  const addresses = params.addresses ?? createHubAddresses()
  const canonical = (url: string): string | null => {
    try {
      return addresses.canonical(url)
    } catch {
      return null
    }
  }
  const stateOf = async (handle: GroupHandle): Promise<CommittedState> => ({
    snapshot: snapshotOf(handle),
    complete: await handle.isLedgerComplete(),
  })
  const committed = new Map<string, CommittedState>()
  const transactions = new Map<TScope, Map<string, CommittedState>>()
  const origins = new Map<TScope, Map<string, InstallOrigin>>()
  const frames = (tx: TScope) => {
    if (!storage.isTransactionBound(tx)) throw new Error('Group install requires a transaction')
    let value = transactions.get(tx)
    if (value == null) {
      value = new Map()
      const states = value
      transactions.set(tx, states)
      storage.onCommit(tx, () => {
        for (const [groupID, state] of states) committed.set(groupID, state)
        transactions.delete(tx)
        origins.delete(tx)
      })
      storage.onRollback(tx, () => {
        transactions.delete(tx)
        origins.delete(tx)
      })
    }
    return value
  }
  const origin = ({ tx, groupID, value }: SetInstallOriginParams<TScope>) => {
    frames(tx)
    let entries = origins.get(tx)
    if (entries == null) {
      entries = new Map()
      origins.set(tx, entries)
    }
    entries.set(groupID, value)
  }
  const saveMove = async ({ tx, record, entry, previous, cause }: SaveMoveParams<TScope>) => {
    const hubChange = nextHubChange({ record, entry, previous, cause, canonical })
    if (sameHubChange(hubChange, record.hubChange)) return
    const { groupID, revision } = record
    if (!(await (await storage.device(tx)).groups.replace({ ...record, hubChange })))
      throw new GroupRecordConflictError(groupID)
    storage.onCommit(tx, () => params.onHubChange?.({ groupID, hubChange, revision: revision + 1 }))
  }
  const validate = async ({ tx, handle, hubStoreID }: ValidateGroupParams<TScope>) => {
    const record = await (await storage.device(tx)).groups.get(handle.groupID)
    if (record == null) throw new Error('Group record is missing')
    if (
      !equalBytes(record.anchor, encodeGroupAnchor(handle.anchor)) ||
      record.anchored !== (readHubAnchorKeys(handle.anchor) != null)
    )
      throw new AnchorMismatchError(handle.groupID)
    if (
      record.anchored &&
      (record.hubStoreID == null ||
        (hubStoreID !== undefined && hubStoreID !== record.hubStoreID) ||
        (record.source != null && record.source.hubStoreID !== record.hubStoreID))
    )
      throw new HubStoreMismatchError(handle.groupID)
    return record
  }
  const compare = async ({ tx, handle, seed }: CompareInstallParams<TScope>) => {
    const saved = await validate({ tx, handle })
    const local = frames(tx)
    const held = local.get(handle.groupID) ?? committed.get(handle.groupID)
    const next = await stateOf(handle)
    if (!seed && held == null) throw new Error('Group snapshot is missing before install')
    if (!seed && held != null) {
      const before = held.snapshot
      const after = next.snapshot
      const delta = compareSnapshots({ before, after })
      const source = origins.get(tx)?.get(handle.groupID) ?? {
        cause: before.epoch === after.epoch ? 'ledgerBootstrap' : 'remoteCommit',
      }
      if (next.complete && delta?.selfRemoved !== true)
        await saveMove({
          tx,
          record: saved,
          entry: after.hub,
          previous: held.complete ? before.hub : null,
          cause: source.cause,
        })
      if (delta != null) {
        const change: StateChange = {
          ...delta,
          ...source,
          before: structuredClone(before),
          after: structuredClone(after),
        }
        await settlementHook(() => params.hooks?.stateChanged?.(tx, structuredClone(change)))
        if (delta.selfRemoved) {
          const device = await storage.device(tx)
          const record = await device.groups.get(handle.groupID)
          if (
            record == null ||
            !(await device.groups.replace({ ...record, status: 'removed', hubChange: null }))
          )
            throw new GroupRecordConflictError(handle.groupID)
          await (await storage.group(tx, handle.groupID)).appOutbox.clear()
        }
      }
    }
    local.set(handle.groupID, next)
  }
  const stateHooks: GroupStateHooks<TScope> = {
    saveNeedsTransaction: (_scope, info) => info.epochAdvanced || info.ledgerChanged,
    beforeSave: async (tx, info) => {
      if (!info.epochAdvanced && !info.ledgerChanged) return
      const local = frames(tx)
      if (!local.has(info.groupID)) {
        const before =
          committed.get(info.groupID) ??
          (await registry.readHandle({ groupID: info.groupID, scope: tx, fn: stateOf }))
        local.set(info.groupID, structuredClone(before))
      }
    },
    afterSave: async (tx, info) => {
      if (info.handle == null) {
        if (info.epochAdvanced || info.ledgerChanged)
          throw new Error('Control state save requires a handle')
        return
      }
      if (storage.isTransactionBound(tx) || info.epochAdvanced || info.ledgerChanged)
        await compare({ tx, handle: info.handle, seed: false })
    },
    beforeSeedSave: async (tx, info) => {
      frames(tx)
      await validate({ tx, handle: info.handle })
    },
    afterSeedSave: async (tx, info) => {
      await compare({ tx, handle: info.handle, seed: true })
    },
  }
  const registry = new GroupHandleRegistry({
    scopes: storage,
    runtime: params.runtime,
    crypto: params.crypto,
    hooks: stateHooks,
  })
  const install = async ({ input, source, publishID }: InstallWithOriginParams<TScope>) => {
    if (input.groupID !== input.handle.groupID) throw new Error('Group ID differs')
    await storage.withTransaction(input.scope ?? storage.base, async (tx) => {
      await validate({ tx, handle: input.handle, hubStoreID: input.hubStoreID })
      origin({
        tx,
        groupID: input.groupID,
        value: publishID == null ? source : { ...source, publishID },
      })
      if (publishID != null) {
        const records = (await storage.device(tx)).groups
        const record = await records.get(input.groupID)
        if (record?.installedPublishID === publishID) return
        if (
          record == null ||
          !(await records.replace({ ...record, installedPublishID: publishID }))
        )
          throw new GroupRecordConflictError(input.groupID)
      }
      const replaced = await registry.replaceHandle({
        ...input,
        guard: input.guard ?? retainsKnownEffects(input.handle),
        scope: tx,
      })
      origins.get(tx)?.delete(input.groupID)
      if (!replaced) throw new Error('Group state replacement refused')
    })
  }
  return {
    registry,
    stateHooks,
    access: (groupID, options) => {
      const delegated = createRegistryHandleAccess({
        registry,
        groupID,
        scope: storage.base,
        entrySlot: options?.entrySlot,
        initialEpoch: registry.groupEpoch(groupID) ?? 0,
      })
      let activeScope: { tx: TScope } | undefined
      return {
        ...delegated,
        controllerChains: (chains) => {
          if (activeScope == null) throw new Error('Controller chains require an active mutation')
          origin({
            tx: activeScope.tx,
            groupID,
            value: { cause: 'remoteCommit', controllerChains: structuredClone(chains) },
          })
        },
        mutate: (fn) =>
          registry.withHandleReplacingInTransaction({
            groupID,
            options,
            scope: storage.base,
            fn: async ({ handle, scope }) => {
              let updated = handle
              activeScope = { tx: scope }
              try {
                const result = await fn(handle, async (candidate) => {
                  updated = candidate
                })
                return { result, updated }
              } finally {
                activeScope = undefined
              }
            },
          }),
        replace: ({ next, guard }) =>
          install({
            input: { groupID, handle: next, guard, precondition: options?.precondition?.(next) },
            source: { cause: 'recovery' },
          }),
      }
    },
    snapshot: async (groupID) => {
      const value = committed.get(groupID) ?? (await registry.readHandle({ groupID, fn: stateOf }))
      committed.set(groupID, value)
      return structuredClone(value.snapshot)
    },
    seed: async (input) => {
      if (input.groupID !== input.handle.groupID) throw new Error('Group ID differs')
      await storage.withTransaction(input.scope ?? storage.base, async (tx) => {
        await validate({ tx, handle: input.handle, hubStoreID: input.hubStoreID })
        await registry.seed({ ...input, scope: tx, replace: input.cause === 'rejoin' })
        const { snapshot, complete } = await stateOf(input.handle)
        if (complete)
          await saveMove({
            tx,
            record: await validate({ tx, handle: input.handle }),
            entry: snapshot.hub,
            previous: null,
            cause: input.cause,
          })
        await params.hooks?.joined?.(tx, {
          cause: input.cause,
          snapshot,
          ...(input.appData == null ? {} : { appData: input.appData.slice() }),
        })
      })
    },
    adoptOwn: (input) =>
      install({
        input,
        source: {
          cause: 'ownCommit',
          ...(input.appData == null ? {} : { appData: input.appData.slice() }),
        },
        publishID: input.publishID,
      }),
    replaceRecovery: (input) => install({ input, source: { cause: 'recovery' } }),
    adoptJournalled: async ({ groupID, blob, restore }) => {
      await storage.withTransaction(storage.base, async (tx) => {
        const entry = await (await storage.group(tx, groupID)).commitJournal.get()
        if (entry == null || !equalBytes(entry.journal, blob))
          throw new Error('Commit journal blob differs')
        const record = await (await storage.device(tx)).groups.get(groupID)
        if (record?.installedPublishID === entry.publishID) return
        const candidate = await restore(entry.journal.slice(), tx, entry.controllerChains)
        await install({
          input: { groupID, handle: candidate.handle, scope: tx },
          source: {
            cause: 'ownCommit',
            appData: candidate.appData?.slice(),
            controllerChains: structuredClone(candidate.controllerChains ?? entry.controllerChains),
          },
          publishID: entry.publishID,
        })
      })
    },
  }
}
