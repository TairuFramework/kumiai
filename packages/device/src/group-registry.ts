import type { CryptoProvider } from '@kokuin/crypto'
import type { GroupHandle } from '@kumiai/mls'
import { encodeGroupAnchor, readHubAnchorKeys } from '@kumiai/mls'
import {
  createRegistryHandleAccess,
  GroupHandleRegistry,
  type GroupStateHooks,
  type GroupStatePrecondition,
  type HandleCallOptions,
  retainsKnownEffects,
  type TransactionalHandleAccess,
} from '@kumiai/mls-rpc'
import { equalBytes } from '@sozai/bytes'
import { EventEmitter, type EventsSource } from '@sozai/event'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { DeviceControllerChains } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import { AnchorMismatchError, GroupRecordConflictError, HubStoreMismatchError } from './errors.js'
import { settlementHook } from './hook-errors.js'
import { type HubMoveCause, nextHubChange, sameHubChange } from './hub-move-record.js'
import { createHubAddresses, type HubAddresses } from './hub-url.js'
import type { GroupRecord, HubChange } from './records.js'
import { type KnownRoles, knownRolesOf, withoutHeld } from './role-changes.js'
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
  beforeDelete?(tx: TScope, last: GroupSnapshot): void
  logger?: Logger
}
export type SavedHubChange = { groupID: string; hubChange: HubChange | null; revision: number }
export type DeviceGroupRegistryEvents = {
  hubChanged: SavedHubChange
  unconfirmedWrite: { groupID: string }
  reloadFailed: { groupID: string; error: unknown }
}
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
export type DeviceHandleAccess<TScope> = TransactionalHandleAccess<TScope> & {
  controllerChains(chains: DeviceControllerChains): void
}
export type DeviceGroupRegistry<TScope> = {
  events: EventsSource<DeviceGroupRegistryEvents>
  withTransaction: DeviceStorage<TScope>['withTransaction']
  registry: GroupHandleRegistry<TScope>
  stateHooks: GroupStateHooks<TScope>
  access(groupID: string, options?: DeviceHandleAccessOptions<TScope>): DeviceHandleAccess<TScope>
  snapshot(groupID: string): Promise<GroupSnapshot>
  retryReload(groupID: string): Promise<void>
  rolesBeforeRecovery(groupID: string): KnownRoles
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
  const events = new EventEmitter<DeviceGroupRegistryEvents>({ logger: params.logger })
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
  const recoveredRoles = new Map<string, KnownRoles>()
  const versions = new Map<string, number>()
  const versionOf = (groupID: string) => versions.get(groupID) ?? 0
  const setCommitted = (groupID: string, state: CommittedState) => {
    versions.set(groupID, versionOf(groupID) + 1)
    committed.set(groupID, state)
  }
  const forgetCommitted = (groupID: string) => {
    versions.set(groupID, versionOf(groupID) + 1)
    committed.delete(groupID)
  }
  const transactions = new Map<TScope, Map<string, CommittedState>>()
  const uncertain = new Set<string>()
  const failedReloads = new Set<string>()
  const reload = async (groupID: string) => {
    try {
      await registry.reload(groupID).dropped
    } catch (error) {
      failedReloads.add(groupID)
      throw error
    }
    failedReloads.delete(groupID)
    uncertain.delete(groupID)
    forgetCommitted(groupID)
    events.fire('unconfirmedWrite', { groupID })
  }
  const written = new Map<TScope, Set<string>>()
  const withTransaction: DeviceStorage<TScope>['withTransaction'] = async (scope, fn) => {
    if (storage.isTransactionBound(scope)) return storage.withTransaction(scope, fn)
    const touched = new Set<string>()
    let finished = false
    try {
      return await storage.withTransaction(scope, async (tx) => {
        written.set(tx, touched)
        try {
          const result = await fn(tx)
          finished = true
          return result
        } finally {
          written.delete(tx)
        }
      })
    } catch (error) {
      for (const groupID of finished ? touched : []) {
        uncertain.add(groupID)
        forgetCommitted(groupID)
        void reload(groupID).catch((error) => events.fire('reloadFailed', { groupID, error }))
      }
      throw error
    }
  }
  const origins = new Map<TScope, Map<string, InstallOrigin>>()
  const frames = (tx: TScope) => {
    if (!storage.isTransactionBound(tx))
      throw DeviceErrors.create('GROUP_TRANSACTION_MISSING', {
        message: 'Group install requires a transaction',
      })
    let value = transactions.get(tx)
    if (value == null) {
      value = new Map()
      const states = value
      transactions.set(tx, states)
      storage.onCommit(tx, () => {
        for (const [groupID, state] of states) setCommitted(groupID, state)
        transactions.delete(tx)
        origins.delete(tx)
      })
      storage.onRollback(tx, () => {
        for (const groupID of states.keys()) forgetCommitted(groupID)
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
    const deviceStore = await storage.device(tx)
    if (!(await deviceStore.groups.replace({ ...record, hubChange })))
      throw new GroupRecordConflictError(groupID)
    storage.onCommit(tx, () =>
      events.fire('hubChanged', { groupID, hubChange, revision: revision + 1 }),
    )
  }
  const validate = async ({ tx, handle, hubStoreID }: ValidateGroupParams<TScope>) => {
    const deviceStore = await storage.device(tx)
    const record = await deviceStore.groups.get(handle.groupID)
    if (record == null)
      throw DeviceErrors.create('GROUP_RECORD_MISSING', { message: 'Group record is missing' })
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
    if (!seed && held == null)
      throw DeviceErrors.create('GROUP_SNAPSHOT_MISSING', {
        message: 'Group snapshot is missing before install',
      })
    if (!seed && held != null) {
      const before = held.snapshot
      const after = next.snapshot
      if (
        before.epoch !== after.epoch ||
        origins.get(tx)?.get(handle.groupID)?.cause === 'recovery'
      ) {
        const { commitJournal, adoptionObligations } = await storage.group(tx, handle.groupID)
        for (const entry of await commitJournal.listRefused())
          await adoptionObligations.clear(entry.publishID)
        await commitJournal.forgetRefused()
      }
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
      if (source.cause === 'recovery') {
        const tokens = withoutHeld({
          ledger: after.ledger,
          tokens: before.ledger.map(({ token }) => token),
        })
        const known = knownRolesOf({ ledger: before.ledger, tokens })
        storage.onCommit(tx, () => {
          const { groupID } = handle
          recoveredRoles.set(groupID, { ...recoveredRoles.get(groupID), ...known })
        })
      }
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
          const groupStore = await storage.group(tx, handle.groupID)
          await groupStore.appOutbox.clear()
        }
      }
    }
    local.set(handle.groupID, next)
  }
  const stateHooks: GroupStateHooks<TScope> = {
    saveNeedsTransaction: (_scope, info) => info.epochAdvanced || info.ledgerChanged,
    beforeSave: async (tx, info) => {
      written.get(tx)?.add(info.groupID)
      if (
        !info.epochAdvanced &&
        !info.ledgerChanged &&
        (committed.has(info.groupID) || !storage.isTransactionBound(tx))
      )
        return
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
          throw DeviceErrors.create('GROUP_HANDLE_MISSING', {
            message: 'Control state save requires a handle',
          })
        return
      }
      if (storage.isTransactionBound(tx) || info.epochAdvanced || info.ledgerChanged)
        await compare({ tx, handle: info.handle, seed: false })
    },
    beforeSeedSave: async (tx, info) => {
      written.get(tx)?.add(info.groupID)
      frames(tx)
      await validate({ tx, handle: info.handle })
    },
    afterSeedSave: async (tx, info) => {
      await compare({ tx, handle: info.handle, seed: true })
    },
    beforeDelete: async (tx, info) => {
      written.get(tx)?.add(info.groupID)
      params.beforeDelete?.(tx, snapshotOf(info.handle))
    },
  }
  const resolve = storage.resolveControllerChain
  const registry = new GroupHandleRegistry({
    scopes: {
      base: storage.base,
      isTransactionBound: (scope) => storage.isTransactionBound(scope),
      withTransaction,
      onCommit: (scope, fn) => storage.onCommit(scope, fn),
      onRollback: (scope, fn) => storage.onRollback(scope, fn),
      store: (scope) => storage.store(scope),
      ...(resolve == null
        ? {}
        : { resolveControllerChain: (scope: TScope) => resolve.call(storage, scope) }),
    },
    runtime: params.runtime,
    crypto: params.crypto,
    hooks: stateHooks,
  })
  const install = async ({ input, source, publishID }: InstallWithOriginParams<TScope>) => {
    if (input.groupID !== input.handle.groupID)
      throw DeviceErrors.create('GROUP_ID_MISMATCH', { message: 'Group ID differs' })
    const scope = input.scope ?? storage.base
    const write = async (tx: TScope) => {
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
      if (!replaced)
        throw DeviceErrors.create('GROUP_REPLACEMENT_REFUSED', {
          message: 'Group state replacement refused',
        })
    }
    if (storage.isTransactionBound(scope)) await withTransaction(scope, write)
    else
      await registry.holdGroupWrites({
        groupID: input.groupID,
        fn: () => withTransaction(scope, write),
      })
  }
  return {
    events,
    withTransaction,
    registry,
    stateHooks,
    access: (groupID, options) => {
      const delegated = createRegistryHandleAccess({
        registry,
        groupID,
        scope: storage.base,
        entrySlot: options?.entrySlot,
        initialEpoch: registry.groupEpoch(groupID) ?? 0,
        precondition: options?.precondition,
        settlesAdoption: true,
        adoptHandle: ({ handle, guard, precondition }) =>
          install({
            input: { groupID, handle, guard, precondition },
            source: { cause: 'recovery' },
          }),
      })
      let activeScope: { tx: TScope } | undefined
      return {
        ...delegated,
        controllerChains: (chains) => {
          if (activeScope == null)
            throw DeviceErrors.create('CONTROLLER_CHAINS_REFUSED', {
              message: 'Controller chains require an active mutation',
            })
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
      }
    },
    rolesBeforeRecovery: (groupID) => recoveredRoles.get(groupID) ?? {},
    retryReload: async (groupID) => {
      if (failedReloads.has(groupID)) await reload(groupID)
    },
    snapshot: async (groupID) => {
      const held = committed.get(groupID)
      if (held != null) return structuredClone(held.snapshot)
      const version = versionOf(groupID)
      const value = await registry.readHandle({ groupID, fn: stateOf })
      if (!uncertain.has(groupID) && versionOf(groupID) === version) committed.set(groupID, value)
      return structuredClone(value.snapshot)
    },
    seed: async (input) => {
      if (input.groupID !== input.handle.groupID)
        throw DeviceErrors.create('GROUP_ID_MISMATCH', { message: 'Group ID differs' })
      await withTransaction(input.scope ?? storage.base, async (tx) => {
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
    adoptJournalled: ({ groupID, blob, restore }) =>
      registry.holdGroupWrites({
        groupID,
        fn: () =>
          withTransaction(storage.base, async (tx) => {
            const groupStore = await storage.group(tx, groupID)
            const entry = await groupStore.commitJournal.get()
            if (entry == null || !equalBytes(entry.journal, blob))
              throw DeviceErrors.create('COMMIT_JOURNAL_MISMATCH', {
                message: 'Commit journal blob differs',
              })
            const deviceStore = await storage.device(tx)
            const record = await deviceStore.groups.get(groupID)
            if (record?.installedPublishID === entry.publishID) return
            const candidate = await restore(entry.journal.slice(), tx, entry.controllerChains)
            await install({
              input: { groupID, handle: candidate.handle, scope: tx },
              source: {
                cause: 'ownCommit',
                appData: candidate.appData?.slice(),
                controllerChains: structuredClone(
                  candidate.controllerChains ?? entry.controllerChains,
                ),
              },
              publishID: entry.publishID,
            })
          }),
      }),
  }
}
