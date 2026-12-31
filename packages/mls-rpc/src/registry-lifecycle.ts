import {
  MLSErrors,
  readGroupStateSummary,
  restoreGroupState,
  restoreGroupStateForDeletion,
  serializeGroupState,
} from '@kumiai/mls'
import { getErrorDetails } from '@sozai/error'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { GroupStateHooks, GroupStateSaveInfo } from './group-state-scopes.js'
import type { StoredGroupState } from './group-state-store.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryMutations } from './registry-mutations.js'
import type { RegistrySenderLease } from './registry-sender-lease.js'
import type { RegistrySnapshots } from './registry-snapshots.js'
import {
  createStaleStateError,
  type DeleteHandleParams,
  GroupHandleConflictError,
  type LoadRequiredParams,
  type LoadRowParams,
  MissingGroupMLSStateError,
  type PersistParams,
  prepareRestoredHandle,
  type ReplaceHandleParams,
  type RestoredHandle,
  type RestoreSharedParams,
  restrictSender,
  type SeedParams,
  storedEpoch,
  type TransactionIntent,
} from './registry-types.js'

export type RegistryLifecycleParams<TScope> = {
  facade: Pick<
    GroupHandleRegistry<TScope>,
    'replaceHandle' | 'deleteHandle' | 'handleLineage' | 'invalidate'
  >
  core: RegistryCore<TScope>
  snapshots: RegistrySnapshots<TScope>
  mutations: RegistryMutations<TScope>
  durableOpen: RegistryDurableOpen<TScope>
  senderLease: RegistrySenderLease<TScope>
  hooks: GroupStateHooks<TScope> | undefined
}

export class RegistryLifecycle<TScope> {
  #params: RegistryLifecycleParams<TScope>
  #hooks: GroupStateHooks<TScope> | undefined
  #restoring: Map<string, { scope: TScope; generation: number; promise: Promise<RestoredHandle> }> =
    new Map()

  constructor(params: RegistryLifecycleParams<TScope>) {
    this.#params = params
    this.#hooks = params.hooks
  }

  restoreShared({
    scope,
    groupID,
    generation,
  }: RestoreSharedParams<TScope>): Promise<RestoredHandle> {
    if (
      scope === this.#params.core.scopes.base &&
      this.#params.snapshots.committedAbsent.has(groupID)
    ) {
      return Promise.reject(new MissingGroupMLSStateError(groupID))
    }
    const inFlight = this.#restoring.get(groupID)
    if (inFlight != null) {
      return inFlight.scope === scope && inFlight.generation === generation
        ? inFlight.promise
        : this.#loadRequired({ scope, groupID, generation })
    }
    const promise = this.#loadRequired({ scope, groupID, generation })
    this.#restoring.set(groupID, { scope, generation, promise })
    void promise
      .finally(() => {
        if (this.#restoring.get(groupID)?.promise === promise) {
          this.#restoring.delete(groupID)
        }
      })
      .catch(() => {})
    return promise
  }

  async replaceHandle({
    groupID,
    handle,
    scope: providedScope,
    requireNewerEpoch,
    precondition,
    guard,
  }: ReplaceHandleParams<TScope>): Promise<boolean> {
    const options = { scope: providedScope, requireNewerEpoch, precondition, guard }

    const scope = options?.scope ?? this.#params.core.scopes.base
    if (options?.precondition != null && !this.#params.core.scopes.isTransactionBound(scope)) {
      return this.#params.mutations.holdGroupWrites({
        groupID,
        fn: () =>
          this.#params.core.scopes.withTransaction(scope, (tx) =>
            this.#params.facade.replaceHandle({ groupID, handle, ...options, scope: tx }),
          ),
      })
    }
    return this.#params.mutations.durableMutation({
      groupID,
      scope,
      fn: async ({ handle: held, scope: tx }) => {
        await options?.guard?.(held)
        restrictSender(handle)
        if (precondition != null && !(await precondition(tx, handle)))
          return { result: false, updated: held, persist: false }
        if (
          handle.epoch < held.epoch ||
          (options?.requireNewerEpoch === true && handle.epoch === held.epoch)
        ) {
          this.#params.core.logger.warn('replaceHandle: refused a handle behind the one held', {
            groupID,
            heldEpoch: Number(held.epoch),
            offeredEpoch: Number(handle.epoch),
          })
          return { result: false, updated: held, persist: false }
        }
        return { result: true, updated: handle }
      },
    })
  }

  async deleteHandle({
    groupID,
    scope,
    expected,
    authoritativeHandle,
  }: DeleteHandleParams<TScope>): Promise<void> {
    if (!this.#params.core.scopes.isTransactionBound(scope))
      return this.#params.mutations.holdGroupWrites({
        groupID,
        fn: () =>
          this.#params.core.scopes.withTransaction(scope, (tx) =>
            this.#params.facade.deleteHandle({ groupID, scope: tx, expected, authoritativeHandle }),
          ),
      })
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const p2pStore = await this.#params.core.scopes.store(scope)
    const row = await p2pStore.get(groupID, { includeDeleted: true })
    if (row == null || row.deleted) {
      await this.loadRow({ scope, groupID, generation: this.#params.core.generation(groupID) })
    }
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    if (
      expected != null &&
      (row == null ||
        row.deleted ||
        storedEpoch(row) !== expected.epoch ||
        row.stateVersion !== expected.stateVersion)
    ) {
      throw new GroupHandleConflictError(groupID)
    }
    if (row == null || row.deleted) return
    try {
      await this.loadRow({ scope, groupID, generation: this.#params.core.generation(groupID) })
    } catch (error) {
      if (
        !MLSErrors.isDirect(error, 'CONTROLLER_HEAD_UNAVAILABLE') &&
        !(
          MLSErrors.isDirect(error, 'LEAF_BINDING_INVALID') &&
          getErrorDetails(error)?.data.detail === 'controller-mismatch'
        )
      )
        throw error
    }
    const handle = await restoreGroupStateForDeletion({
      serialized:
        authoritativeHandle == null ? row.serialized : serializeGroupState(authoritativeHandle),
      resolveControllerChain: this.#params.core.resolverFor(scope),
      crypto: this.#params.core.crypto,
      yield: false,
    })
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    await this.#hooks?.beforeDelete?.(scope, { groupID, handle })
    if (scope === this.#params.core.scopes.base) {
      const removed = await p2pStore.delete({
        groupID,
        expected: {
          epoch: storedEpoch(row),
          stateVersion: row.stateVersion,
        },
      })
      if (!removed) throw new GroupHandleConflictError(groupID)
      this.#params.snapshots.publishCommitted(groupID, {
        handle: null,
        version: { epoch: storedEpoch(row), stateVersion: row.stateVersion + 1 },
      })
      return
    }
    const entry = this.#params.core.getOrCreateEntry(groupID)
    const intent = await this.#params.mutations.runLocked({
      groupID,
      entry,
      fn: async () => {
        if (entry.intent != null && entry.intent.scope !== scope) {
          throw new GroupHandleConflictError(groupID)
        }
        if (entry.intent != null) return entry.intent
        let finish: () => void = () => {}
        const settled = new Promise<void>((resolve) => {
          finish = resolve
        })
        const created: TransactionIntent<TScope> = {
          adoption: { revoked: [], beacons: [] },
          scope,
          handle: entry.handle,
          epoch: storedEpoch(row),
          version: row.stateVersion,
          deleted: true,
          written: false,
          invalid: false,
          finish,
          settled,
        }
        entry.intent = created
        this.#params.core.scopes.onCommit(scope, () => {
          if (entry.intent === created) {
            entry.intent = null
            if (created.written && created.deleted) {
              this.#params.snapshots.publishCommitted(groupID, {
                handle: null,
                version: { epoch: created.epoch, stateVersion: created.version },
              })
            }
          }
          created.finish()
        })
        this.#params.core.scopes.onRollback(scope, () => {
          if (entry.intent === created) entry.intent = null
          created.finish()
        })
        return created
      },
    })
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const removed = await p2pStore.delete({
      groupID,
      expected: {
        epoch: storedEpoch(row),
        stateVersion: row.stateVersion,
      },
    })
    if (!removed) throw new GroupHandleConflictError(groupID)
    intent.deleted = true
    intent.written = true
    intent.epoch = storedEpoch(row)
    intent.version = row.stateVersion + 1
  }

  async seed(params: SeedParams<TScope>): Promise<void> {
    const { groupID, handle, scope, replace } = params
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    restrictSender(handle)
    const { row, restored } = await this.loadRow({
      scope,
      groupID,
      generation: this.#params.core.generation(groupID),
    })
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    if (row != null && !row.deleted && replace !== true) {
      throw new Error(`GroupHandleRegistry.seed: handle already stored for group ${groupID}`)
    }
    const seeded = handle.clone()
    seeded.retainRecoveryReceipts(
      row != null && !row.deleted ? readGroupStateSummary(row.serialized).recoveryReceipts : [],
    )
    const serialized = serializeGroupState(seeded)
    if (row != null && !row.deleted && storedEpoch(row) >= serialized.epoch) {
      throw new GroupHandleConflictError(groupID)
    }
    if (row != null && storedEpoch(row) >= serialized.epoch)
      throw new GroupHandleConflictError(groupID)
    const displacing = row != null && !row.deleted
    const displace = (): void => {
      this.#params.snapshots.lineages.set(groupID, this.#params.facade.handleLineage(groupID) + 1)
    }
    const nextVersion = row == null ? 0 : row.stateVersion + 1
    const entry = this.#params.core.getOrCreateEntry(groupID)
    let intent: TransactionIntent<TScope> | null = null
    if (scope !== this.#params.core.scopes.base) {
      await this.#params.mutations.runLocked({
        groupID,
        entry,
        fn: async () => {
          if (entry.intent != null) throw new GroupHandleConflictError(groupID)
          let finish: () => void = () => {}
          const settled = new Promise<void>((resolve) => {
            finish = resolve
          })
          intent = {
            adoption: { revoked: [], beacons: [] },
            scope,
            handle: seeded,
            epoch: serialized.epoch,
            version: nextVersion,
            deleted: false,
            written: false,
            invalid: false,
            finish,
            settled,
          }
          entry.intent = intent
          this.#params.core.scopes.onCommit(scope, () => {
            if (entry.intent !== intent) return
            entry.intent = null
            let displaced = false
            if (intent?.invalid) this.#params.facade.invalidate(groupID)
            else if (intent?.written && !intent.deleted) {
              handle.retainRecoveryReceipts(seeded.recoveryReceipts)
              if (displacing) {
                displace()
                displaced = true
              }
              this.#params.snapshots.installCommittedIntent({ groupID, entry, intent })
            }
            intent?.finish()
            if (displaced) this.#params.snapshots.notifyDisplaced(groupID)
          })
          this.#params.core.scopes.onRollback(scope, () => {
            if (entry.intent === intent) entry.intent = null
            intent?.finish()
          })
        },
      })
    }
    await this.#params.core.scopes.withTransaction(scope, async (tx) => {
      const store = await this.#params.core.scopes.store(tx)
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      await this.#hooks?.beforeSeedSave?.(tx, { groupID, handle })
      const saved = await store.save({
        groupID,
        serialized,
        stateVersion: nextVersion,
        expected: row == null ? null : { epoch: storedEpoch(row), stateVersion: row.stateVersion },
      })
      if (!saved) {
        if (entry.intent?.scope === scope) entry.intent.invalid = true
        throw new GroupHandleConflictError(groupID)
      }
      await this.#hooks?.afterSeedSave?.(tx, {
        groupID,
        handle,
        previous: () => (displacing ? (restored as RestoredHandle).handle : null),
      })
    })
    if (entry.intent?.scope === scope) entry.intent.written = true

    if (intent == null)
      this.#params.core.scopes.onCommit(scope, () => {
        handle.retainRecoveryReceipts(seeded.recoveryReceipts)
        if (displacing) displace()
        this.#params.snapshots.publishCommitted(groupID, {
          handle,
          version: { epoch: serialized.epoch, stateVersion: nextVersion },
        })
        if (displacing) this.#params.snapshots.notifyDisplaced(groupID)
      })
    this.#params.core.scopes.onCommit(scope, () => handle.confirmAdopted())
  }

  async #loadRequired({
    scope,
    groupID,
    generation,
  }: LoadRequiredParams<TScope>): Promise<RestoredHandle> {
    const { restored } = await this.loadRow({ scope, groupID, generation })
    if (restored == null) throw new MissingGroupMLSStateError(groupID)
    const entry = this.#params.core.entries.get(groupID)
    if (
      scope === this.#params.core.scopes.base &&
      this.#params.core.generation(groupID) === generation &&
      entry?.handle == null &&
      entry?.intent == null &&
      this.#params.snapshots.isBehindPublished(groupID, {
        epoch: Number(restored.handle.epoch),
        stateVersion: restored.stateVersion,
      })
    )
      throw createStaleStateError(groupID)
    return restored
  }

  async loadRow({ scope, groupID, generation }: LoadRowParams<TScope>): Promise<{
    row: StoredGroupState | undefined
    restored: RestoredHandle | null
  }> {
    const observedVersion = this.#params.snapshots.publishedVersions.get(groupID)
    const p2pStore = await this.#params.core.scopes.store(scope)
    const row = await p2pStore.get(groupID, { includeDeleted: true })
    if (row == null || row.deleted) {
      this.#params.core.logger.debug('restore: no MLS state', { groupID })
      const entry = this.#params.core.getOrCreateEntry(groupID)
      await this.#params.mutations.runLocked({
        groupID,
        entry,
        fn: async () => {
          if (
            this.#params.core.entries.get(groupID) === entry &&
            this.#params.core.generation(groupID) === generation &&
            entry.intent == null &&
            this.#params.snapshots.publishedVersions.get(groupID) === observedVersion
          ) {
            this.#params.snapshots.publishCommitted(groupID, {
              handle: null,
              version:
                row == null
                  ? (observedVersion ?? null)
                  : { epoch: storedEpoch(row), stateVersion: row.stateVersion },
            })
          }
        },
      })
      return { row, restored: null }
    }
    const entry = this.#params.core.getOrCreateEntry(groupID)
    const cachedHandle = await this.#params.mutations.runLocked({
      groupID,
      entry,
      fn: async () => {
        if (
          this.#params.core.entries.get(groupID) !== entry ||
          this.#params.core.generation(groupID) !== generation ||
          entry.intent != null ||
          entry.handle == null ||
          entry.durableEpoch !== storedEpoch(row) ||
          entry.durableVersion !== row.stateVersion ||
          entry.receiverDirty > 0 ||
          entry.receiverFlush != null
        )
          return null
        return entry.handle.clone({
          resolveControllerChain: this.#params.core.resolverFor(scope),
        })
      },
    })
    const senderHWM = row.senderGenerationHWM ?? 0
    const senderTarget = this.#params.senderLease.restoredSenderTarget({
      groupID,
      epoch: storedEpoch(row),
      hwm: senderHWM,
    })
    if (cachedHandle != null) {
      await prepareRestoredHandle(cachedHandle, senderTarget)
      return {
        row,
        restored: { handle: cachedHandle, stateVersion: row.stateVersion, senderHWM },
      }
    }
    this.#params.core.logger.debug('restore: MLS state', {
      groupID,
      epoch: storedEpoch(row),
    })
    const handle = await restoreGroupState({
      resolveControllerChain: this.#params.core.resolverFor(scope),
      serialized: row.serialized,
      yield: !this.#params.core.scopes.isTransactionBound(scope),
      crypto: this.#params.core.crypto,
    })
    await prepareRestoredHandle(handle, senderTarget)
    const restored = { handle, stateVersion: row.stateVersion ?? 0, senderHWM }
    const committed = scope === this.#params.core.scopes.base ? handle : handle.clone()
    await this.#params.mutations.runLocked({
      groupID,
      entry,
      fn: async () => {
        if (
          this.#params.core.entries.get(groupID) !== entry ||
          this.#params.core.generation(groupID) !== generation ||
          entry.intent != null
        )
          return
        this.#params.snapshots.publishCommitted(groupID, {
          handle:
            entry.durableEpoch === storedEpoch(row) &&
            entry.durableVersion === restored.stateVersion
              ? (entry.handle ?? committed)
              : committed,
          version: { epoch: storedEpoch(row), stateVersion: restored.stateVersion },
          senderHWM: scope === this.#params.core.scopes.base ? senderHWM : undefined,
        })
      },
    })
    return { row, restored }
  }

  async persist({
    scope,
    groupID,
    serialized,
    stateVersion,
    expected,
    ledgerChanged = false,
    handle,
  }: PersistParams<TScope>): Promise<number> {
    const info: GroupStateSaveInfo = {
      groupID,
      epoch: serialized.epoch,
      stateVersion,
      epochAdvanced: serialized.epoch > expected.epoch,
      ledgerChanged,
      handle,
    }
    const persist = async (tx: TScope): Promise<number> => {
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      const store = await this.#params.core.scopes.store(tx)
      await this.#hooks?.beforeSave?.(tx, info)
      const saved = await store.save({ groupID, serialized, stateVersion, expected })
      if (!saved) throw new GroupHandleConflictError(groupID)
      await this.#hooks?.afterSave?.(tx, info)
      this.#params.core.logger.debug('persist: MLS state', { groupID, epoch: serialized.epoch })
      return stateVersion
    }
    return this.#hooks?.saveNeedsTransaction?.(scope, info) === true
      ? this.#params.core.scopes.withTransaction(scope, persist)
      : persist(scope)
  }
}
