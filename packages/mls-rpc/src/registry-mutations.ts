import {
  type GroupHandle,
  readGroupStateSummary,
  restoreGroupState,
  type SerializedGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import { equalBytes } from '@sozai/bytes'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { GroupStateVersion, StoredGroupState } from './group-state-store.js'
import { PendingWork } from './pending-work.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryLifecycle } from './registry-lifecycle.js'
import type { RegistryReceive } from './registry-receive.js'
import type { RegistrySenderLease } from './registry-sender-lease.js'
import type { RegistrySnapshots } from './registry-snapshots.js'
import {
  type DurableMutationParams,
  type Entry,
  GroupHandleConflictError,
  GroupHandleLockedError,
  GroupStateUncertainError,
  type HoldGroupWritesParams,
  MissingGroupMLSStateError,
  prepareRestoredHandle,
  type RunLockedParams,
  restrictSender,
  storedEpoch,
  type TransactionIntent,
  type WithHandleParams,
  type WithHandleReplacingInTransactionParams,
  type WithHandleReplacingParams,
  type WithLockedHandleParams,
} from './registry-types.js'

export type RegistryMutationsParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'flushReceives' | 'invalidate'>
  core: RegistryCore<TScope>
  durableOpen: RegistryDurableOpen<TScope>
  receive: RegistryReceive<TScope>
  lifecycle: RegistryLifecycle<TScope>
  senderLease: RegistrySenderLease<TScope>
  snapshots: RegistrySnapshots<TScope>
}

export class RegistryMutations<TScope> {
  #params: RegistryMutationsParams<TScope>
  #holds = new PendingWork()
  #saves = new PendingWork()

  constructor(params: RegistryMutationsParams<TScope>) {
    this.#params = params
  }

  withHandle<T>({ groupID, fn, scope }: WithHandleParams<T, TScope>): Promise<T> {
    return this.durableMutation({
      groupID,
      scope: scope ?? this.#params.core.scopes.base,
      fn: async ({ handle: working, persist }) => ({
        result: await fn(working, persist),
        updated: working,
      }),
    })
  }

  async withHandleReplacing<T>({
    options,
    groupID,
    fn,
    scope,
  }: WithHandleReplacingParams<T, TScope>): Promise<T> {
    return this.durableMutation({
      options,
      groupID,
      scope: scope ?? this.#params.core.scopes.base,
      fn: async ({ handle: working, persist }) => {
        const { result, updated } = await fn(working, persist)
        return { result, updated }
      },
    })
  }

  async withHandleReplacingInTransaction<T>({
    groupID,
    scope,
    fn,
    options,
  }: WithHandleReplacingInTransactionParams<T, TScope>): Promise<T> {
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const run = () =>
      this.#params.core.scopes.withTransaction(scope, (tx) =>
        this.durableMutation({ groupID, scope: tx, fn, options }),
      )
    return this.#params.core.scopes.isTransactionBound(scope)
      ? run()
      : this.holdGroupWrites({ groupID, fn: run })
  }

  async holdGroupWrites<T>({ groupID, fn }: HoldGroupWritesParams<T>): Promise<T> {
    const release = this.#holds.add(groupID)
    try {
      await this.#saves.settled(groupID)
      return await fn()
    } finally {
      release()
    }
  }

  async writesReleased(groupID: string): Promise<void> {
    while (this.#holds.has(groupID)) await this.#holds.settled(groupID)
  }

  async beginBackgroundSave(groupID: string): Promise<() => void> {
    while (this.#holds.has(groupID)) await this.#holds.settled(groupID)
    return this.#saves.add(groupID)
  }

  async durableMutation<T>({
    groupID,
    scope,
    fn,
    options,
  }: DurableMutationParams<T, TScope>): Promise<T> {
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const isBase = scope === this.#params.core.scopes.base
    if (isBase) {
      const dirty = this.#params.core.entries.get(groupID)
      if (dirty?.intent != null) throw new GroupHandleConflictError(groupID)
      if (dirty != null && (dirty.receiverDirty > 0 || dirty.receiverFlush != null)) {
        await this.#params.facade.flushReceives(groupID)
      }
    }
    const deadline = this.#params.core.runtime.monotonicNow() + this.#params.core.mutexTimeoutMs
    for (;;) {
      const entry = this.#params.core.getOrCreateEntry(groupID)
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      const generation = this.#params.core.generation(groupID)
      if (entry.handle == null && entry.intent == null) {
        await this.#params.lifecycle.restoreShared({ scope, groupID, generation })
      }
      let transactionRow: StoredGroupState | undefined
      if (this.#params.core.scopes.isTransactionBound(scope) && entry.intent == null) {
        const store = await this.#params.core.scopes.store(scope)
        transactionRow = await store.get(groupID)
        if (transactionRow == null) throw new MissingGroupMLSStateError(groupID)
      }
      const prepared = await this.runLocked({
        groupID,
        entry,
        fn: async () => {
          this.#params.durableOpen.throwIfUncertainOpen(groupID)
          if (
            this.#params.core.entries.get(groupID) !== entry ||
            this.#params.core.generation(groupID) !== generation
          ) {
            return { retry: true as const }
          }
          if (entry.intent != null && entry.intent.scope !== scope) {
            throw new GroupHandleConflictError(groupID)
          }
          if (entry.intent?.deleted) throw new GroupHandleConflictError(groupID)
          if (isBase && entry.writeGate != null) {
            return { wait: entry.writeGate }
          }
          let source = entry.intent?.handle ?? entry.handle
          if (source == null) return { retry: true as const }
          let expected = {
            epoch: entry.durableEpoch ?? Number(source.epoch),
            stateVersion: entry.durableVersion,
          }
          let refreshed = false
          if (
            entry.intent == null &&
            transactionRow != null &&
            !transactionRow.deleted &&
            (storedEpoch(transactionRow) !== expected.epoch ||
              transactionRow.stateVersion !== expected.stateVersion)
          ) {
            let serialized = transactionRow.serialized
            if (storedEpoch(transactionRow) === Number(source.epoch))
              serialized = this.#params.receive.mergeReceiveState({
                groupID,
                durable: serialized,
                volatile: serializeGroupState(source).mlsState,
              })
            source = await restoreGroupState({
              resolveControllerChain: this.#params.core.resolverFor(scope),
              serialized,
              crypto: this.#params.core.crypto,
              yield: !this.#params.core.scopes.isTransactionBound(scope),
            })
            await prepareRestoredHandle(
              source,
              this.#params.senderLease.restoredSenderTarget({
                groupID,
                epoch: storedEpoch(transactionRow),
                hwm: transactionRow.senderGenerationHWM,
              }),
            )
            expected = {
              epoch: storedEpoch(transactionRow),
              stateVersion: transactionRow.stateVersion,
            }
            refreshed = true
          }
          entry.mutations++
          let release: (() => void) | null = null
          if (isBase) {
            let finish: () => void = () => {}
            entry.writeGate = new Promise<void>((resolve) => {
              finish = resolve
            })
            release = () => {
              entry.writeGate = null
              finish()
            }
          } else if (entry.intent == null) {
            let finish: () => void = () => {}
            const settled = new Promise<void>((resolve) => {
              finish = resolve
            })
            const intent: TransactionIntent<TScope> = {
              adoption: { revoked: [], beacons: [] },
              scope,
              handle: source,
              epoch: expected.epoch,
              version: expected.stateVersion,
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
              if (intent.invalid) this.#params.facade.invalidate(groupID)
              else if (intent.written) {
                if (intent.deleted)
                  this.#params.snapshots.publishCommitted(groupID, {
                    handle: null,
                    version: { epoch: intent.epoch, stateVersion: intent.version },
                  })
                else this.#params.snapshots.installCommittedIntent({ groupID, entry, intent })
              }
              intent.finish()
            })
            this.#params.core.scopes.onRollback(scope, () => {
              if (entry.intent === intent) {
                entry.intent = null
                if (intent.invalid) this.#params.facade.invalidate(groupID)
              }
              intent.finish()
            })
          }
          const active = entry.intent
          return {
            working: source.clone({
              resolveControllerChain: this.#params.core.resolverFor(scope),
              ...(options?.entrySlot != null || options?.resolveLedgerEntries != null
                ? {
                    resolveLedgerEntries:
                      options.entrySlot?.resolve ?? options.resolveLedgerEntries,
                  }
                : {}),
              ...(options?.onLedgerEntries != null
                ? { onLedgerEntries: options.onLedgerEntries }
                : {}),
            }),
            expected:
              active == null ? expected : { epoch: active.epoch, stateVersion: active.version },
            receiverState:
              entry.receiverDirty > 0 &&
              (active?.handle === entry.handle ||
                (refreshed && Number(source.epoch) === entry.durableEpoch))
                ? serializeGroupState(source)
                : null,
            release,
          }
        },
      })
      if ('wait' in prepared) {
        await prepared.wait
        continue
      }
      if ('retry' in prepared) {
        if (this.#params.core.runtime.monotonicNow() >= deadline)
          throw new GroupHandleConflictError(groupID)
        continue
      }
      let checkpointWritten = false
      const { working } = prepared
      const before = {
        epoch: working.epoch,
        entries: new Set(working.ledger.map((entry) => entry.entryID)),
      }
      const sender = working.senderGeneration()
      try {
        this.#params.durableOpen.throwIfUncertainOpen(groupID)
        let expected = prepared.expected
        let receiverState = prepared.receiverState
        const assertSenderUnchanged = (): void => {
          if (working.epoch === before.epoch && working.senderGeneration() !== sender)
            throw new Error(
              `A handle callback moved the sender generation of group ${groupID}; use encrypt() to send`,
            )
        }
        const retainReceipts = async (handle: GroupHandle): Promise<void> => {
          if (handle === working) return
          const receipts = handle.recoveryReceipts
          const held = working.recoveryReceipts
          if (
            handle.joinReceipt == null &&
            receipts.length === held.length &&
            receipts.every((receipt, index) => {
              const other = held[index]
              return other != null && equalBytes(receipt, other)
            })
          )
            return
          const store = await this.#params.core.scopes.store(scope)
          const row = await store.get(groupID)
          if (
            row == null ||
            row.deleted ||
            storedEpoch(row) !== expected.epoch ||
            row.stateVersion !== expected.stateVersion
          )
            throw new GroupHandleConflictError(groupID)
          handle.retainRecoveryReceipts(readGroupStateSummary(row.serialized).recoveryReceipts)
        }
        const persistCheckpoint = async (handle: GroupHandle): Promise<void> => {
          assertSenderUnchanged()
          restrictSender(handle)
          if (receiverState != null) {
            const version = await this.#params.lifecycle.persist({
              scope,
              groupID,
              serialized: receiverState,
              stateVersion: expected.stateVersion + 1,
              expected,
            })
            expected = { epoch: expected.epoch, stateVersion: version }
            receiverState = null
            checkpointWritten = true
          }
          await retainReceipts(handle)
          const serialized = serializeGroupState(handle)
          const version = await this.#params.lifecycle.persist({
            scope,
            groupID,
            serialized,
            stateVersion: expected.stateVersion + 1,
            expected,
          })
          expected = { epoch: serialized.epoch, stateVersion: version }
          checkpointWritten = true
          if (!isBase && entry.intent?.scope === scope) {
            entry.intent.handle = handle.clone()
            entry.intent.epoch = serialized.epoch
            entry.intent.version = version
            entry.intent.written = true
          }
        }
        const {
          result,
          updated,
          persist = true,
        } = await fn({
          handle: working,
          scope,
          expected: { ...expected },
          persist: persistCheckpoint,
        })
        assertSenderUnchanged()
        this.#params.durableOpen.throwIfUncertainOpen(groupID)
        if (!persist) return result
        restrictSender(updated)
        if (receiverState != null) {
          const version = await this.#params.lifecycle.persist({
            scope,
            groupID,
            serialized: receiverState,
            stateVersion: expected.stateVersion + 1,
            expected,
          })
          expected = { epoch: expected.epoch, stateVersion: version }
        }
        const delta = this.#params.snapshots.adoptionDelta(before, updated)
        await retainReceipts(updated)
        const serialized = serializeGroupState(updated)
        const version = await this.#params.lifecycle.persist({
          scope,
          groupID,
          serialized,
          stateVersion: expected.stateVersion + 1,
          expected,
          ledgerChanged: updated.ledger.some((entry) => !before.entries.has(entry.entryID)),
          handle: updated,
        })
        if (isBase) {
          const written = { epoch: serialized.epoch, stateVersion: version }
          const published = await this.runLocked({
            groupID,
            entry,
            fn: async () => {
              if (this.#params.core.entries.get(groupID) !== entry) return false
              this.#params.snapshots.publishCommitted(groupID, {
                handle: updated,
                version: written,
              })
              return true
            },
          })
          if (!published) this.#dropSupersededEntry(groupID, written)
        } else if (entry.intent?.scope === scope) {
          entry.intent.handle = updated
          entry.intent.epoch = serialized.epoch
          entry.intent.version = version
          entry.intent.written = true
          entry.intent.adoption.revoked.push(...delta.revoked)
          entry.intent.adoption.beacons.push(...delta.beacons)
        }
        if (isBase)
          this.#params.core.scopes.onCommit(scope, () => {
            const held = this.#params.core.entries.get(groupID)?.handle
            if (held !== updated) return
            this.#params.snapshots.notifyAdopted(groupID, delta)
            updated.confirmAdopted()
          })
        return result
      } catch (error) {
        if (checkpointWritten || error instanceof GroupHandleConflictError) {
          if (isBase) {
            this.#params.facade.invalidate(groupID)
          } else if (
            entry.intent?.scope === scope &&
            (checkpointWritten || !entry.intent.written)
          ) {
            entry.intent.invalid = true
          }
        }
        throw error
      } finally {
        prepared.release?.()
      }
    }
  }

  #dropSupersededEntry(groupID: string, written: GroupStateVersion): void {
    const current = this.#params.core.entries.get(groupID)
    if (current == null || current.receiverDirty > 0) return
    if (
      current.handle != null &&
      current.durableEpoch != null &&
      (current.durableEpoch > written.epoch ||
        (current.durableEpoch === written.epoch && current.durableVersion >= written.stateVersion))
    )
      return
    if (current.intent != null) {
      void current.intent.settled.then(() => this.#dropSupersededEntry(groupID, written))
      return
    }
    this.#params.facade.invalidate(groupID)
  }

  async withLockedHandle<T>({
    groupID,
    scope,
    fn,
    keepOnPersistError = false,
  }: WithLockedHandleParams<T, TScope>): Promise<T> {
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    scope ??= this.#params.core.scopes.base
    const deadline = this.#params.core.runtime.monotonicNow() + this.#params.core.mutexTimeoutMs
    for (;;) {
      const entry = this.#params.core.getOrCreateEntry(groupID)
      this.#params.durableOpen.throwIfUncertainOpen(groupID)
      const generation = this.#params.core.generation(groupID)
      if (entry.handle == null)
        await this.#params.lifecycle.restoreShared({ scope, groupID, generation })
      const endSave = keepOnPersistError ? await this.beginBackgroundSave(groupID) : undefined
      try {
        const outcome = await this.runLocked({
          groupID,
          entry,
          fn: async () => {
            this.#params.durableOpen.throwIfUncertainOpen(groupID)
            if (
              this.#params.core.generation(groupID) !== generation ||
              this.#params.core.entries.get(groupID) !== entry
            ) {
              return { retry: true as const }
            }
            if (scope === this.#params.core.scopes.base && entry.writeGate != null) {
              return { wait: entry.writeGate }
            }
            if (entry.handle == null) return { retry: true as const }
            const { result, persist } = await fn(entry, scope)
            const snapshot = entry.handle as GroupHandle
            return {
              result,
              snapshot,
              serialized: persist ? serializeGroupState(snapshot) : null,
              expected: {
                epoch: entry.durableEpoch ?? Number(snapshot.epoch),
                stateVersion: entry.durableVersion,
              },
            }
          },
        })
        if ('wait' in outcome) {
          endSave?.()
          await outcome.wait
          continue
        }
        if ('retry' in outcome) {
          if (this.#params.core.runtime.monotonicNow() >= deadline) {
            throw new GroupHandleLockedError(
              `Group ${groupID} handle could not be held after repeated invalidation`,
            )
          }
          continue
        }
        if (outcome.serialized != null) {
          const serialized = outcome.serialized
          try {
            this.#params.durableOpen.throwIfUncertainOpen(groupID)
            let version: number
            let merged: SerializedGroupState | undefined
            let senderHWM: number | undefined
            try {
              version = await this.#params.lifecycle.persist({
                scope,
                groupID,
                serialized,
                stateVersion: outcome.expected.stateVersion + 1,
                expected: outcome.expected,
              })
            } catch (error) {
              if (!keepOnPersistError || !(error instanceof GroupHandleConflictError)) throw error
              const store = await this.#params.core.scopes.store(scope)
              let savedVersion: number | undefined
              let attempts = 0
              for (; attempts < 8; attempts++) {
                const row = await store.get(groupID)
                if (row == null || row.deleted || storedEpoch(row) !== serialized.epoch) {
                  if (
                    this.#params.core.entries.get(groupID) === entry &&
                    !this.#params.durableOpen.openStaging.has(groupID)
                  ) {
                    this.#params.facade.invalidate(groupID)
                  }
                  throw error
                }
                merged = this.#params.receive.mergeReceiveState({
                  groupID,
                  durable: row.serialized,
                  volatile: serialized.mlsState,
                })
                const saved = await store.save({
                  groupID,
                  serialized: merged,
                  stateVersion: row.stateVersion + 1,
                  expected: { epoch: storedEpoch(row), stateVersion: row.stateVersion },
                })
                if (saved) {
                  savedVersion = row.stateVersion + 1
                  senderHWM = row.senderGenerationHWM
                  break
                }
              }
              if (savedVersion == null) throw error
              this.#params.core.logger.info('persist: merged superseded receiver MLS state', {
                groupID,
                attempts: attempts + 1,
              })
              version = savedVersion
            }
            const written = { epoch: serialized.epoch, stateVersion: version }
            if (merged == null) {
              if (this.#params.core.entries.get(groupID) !== entry) {
                this.#dropSupersededEntry(groupID, written)
              } else if (entry.handle === outcome.snapshot) {
                this.#params.snapshots.publishCommitted(groupID, {
                  handle: outcome.snapshot,
                  version: written,
                })
              }
            } else {
              await this.runLocked({
                groupID,
                entry,
                fn: async () => {
                  if (this.#params.core.entries.get(groupID) !== entry) {
                    this.#dropSupersededEntry(groupID, written)
                    return
                  }
                  const current = entry.handle
                  if (current == null) return
                  if (entry.durableEpoch !== serialized.epoch || entry.durableVersion > version)
                    return
                  const live = this.#params.receive.mergeReceiveState({
                    groupID,
                    durable: merged,
                    volatile: serializeGroupState(current).mlsState,
                  })
                  const handle = await restoreGroupState({
                    resolveControllerChain: this.#params.core.resolverFor(scope),
                    serialized: live,
                    yield: !this.#params.core.scopes.isTransactionBound(scope),
                    crypto: this.#params.core.crypto,
                  })
                  await prepareRestoredHandle(
                    handle,
                    this.#params.senderLease.restoredSenderTarget({
                      groupID,
                      epoch: live.epoch,
                      hwm: senderHWM ?? 0,
                    }),
                  )
                  const baseResolver = this.#params.core.resolverFor(this.#params.core.scopes.base)
                  if (baseResolver != null) handle.setControllerChainResolver(baseResolver)
                  entry.handle = handle
                  this.#params.snapshots.publishCommitted(groupID, {
                    handle,
                    version: written,
                    senderHWM,
                  })
                },
              })
            }
          } catch (error) {
            if (!keepOnPersistError && !(error instanceof GroupStateUncertainError))
              this.#params.facade.invalidate(groupID)
            throw error
          }
        }
        return outcome.result
      } finally {
        endSave?.()
      }
    }
  }

  async #occupy<T>(entry: Entry<TScope>, fn: () => Promise<T>): Promise<T> {
    entry.active = true
    try {
      return await fn()
    } finally {
      entry.active = false
    }
  }

  runLocked<T>({ groupID, entry, fn }: RunLockedParams<T, TScope>): Promise<T> {
    const controller = new AbortController()
    let lockError: Error | undefined
    let timer: { cancel(): void } | undefined
    const result = entry.mutex.run(
      () => {
        timer?.cancel()
        timer = undefined
        return this.#occupy(entry, fn)
      },
      { signal: controller.signal },
    )
    timer = this.#params.core.scheduleMutexTimeout.call(
      this.#params.facade,
      () => {
        lockError = new GroupHandleLockedError(
          `Group ${groupID} handle is locked: no operation released it within ${this.#params.core.mutexTimeoutMs}ms`,
        )
        controller.abort(lockError)
      },
      this.#params.core.mutexTimeoutMs,
    )
    result.then(
      () => timer?.cancel(),
      (error: unknown) => {
        timer?.cancel()
        if (lockError != null && error === lockError) {
          this.#params.core.logger.error('group handle lock not acquired', {
            groupID,
            timeoutMs: this.#params.core.mutexTimeoutMs,
          })
        }
      },
    )
    return result
  }
}
