import { type GroupHandle, MLSErrors, serializeGroupState } from '@kumiai/mls'
import type { PendingAppFrame } from '@kumiai/rpc'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryMutations } from './registry-mutations.js'
import type { RegistryReceive } from './registry-receive.js'
import type { RegistrySnapshots } from './registry-snapshots.js'
import {
  type Entry,
  GroupHandleConflictError,
  type GroupHandleRegistryParams,
  GroupStateUncertainError,
  OpenCASConflictError,
  type OpenStagedFn,
  RECEIVE_FLUSH_MS,
  storedEpoch,
} from './registry-types.js'

export type RegistryDurableOpenParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'invalidate'>
  mutations: RegistryMutations<TScope>
  core: RegistryCore<TScope>
  receive: RegistryReceive<TScope>
  snapshots: RegistrySnapshots<TScope>
  onAppOpenFailure: GroupHandleRegistryParams<TScope>['onAppOpenFailure']
}

export class RegistryDurableOpen<TScope> {
  #params: RegistryDurableOpenParams<TScope>
  #uncertainReads: Set<Promise<void>> = new Set()
  #onAppOpenFailure: GroupHandleRegistryParams<TScope>['onAppOpenFailure']
  #openTails = new Map<string, Promise<void>>()
  #openStaging = new Set<string>()

  constructor(params: RegistryDurableOpenParams<TScope>) {
    this.#params = params
    this.#onAppOpenFailure = params.onAppOpenFailure
  }

  get uncertainReads() {
    return this.#uncertainReads
  }

  get openTails() {
    return this.#openTails
  }

  get openStaging() {
    return this.#openStaging
  }

  openStaged<T>(groupID: string, fn: OpenStagedFn<T>): Promise<T> {
    const previous = this.#openTails.get(groupID) ?? Promise.resolve()
    const run = previous.then(() => this.#openStagedSerial(groupID, fn))
    const tail = run.then(
      () => {},
      () => {},
    )
    this.#openTails.set(groupID, tail)
    void tail.then(() => {
      if (this.#openTails.get(groupID) === tail) this.#openTails.delete(groupID)
    })
    return run
  }

  async #openStagedSerial<T>(groupID: string, fn: OpenStagedFn<T>): Promise<T> {
    this.#openStaging.add(groupID)
    try {
      for (let attempt = 0; attempt < 8; attempt++) {
        const endSave = await this.#params.mutations.beginBackgroundSave(groupID)
        try {
          const captured = await this.#params.mutations.withLockedHandle({
            groupID,
            fn: async (entry) => {
              if (entry.intent != null) throw new GroupHandleConflictError(groupID)
              const handle = entry.handle as GroupHandle
              const serialized = serializeGroupState(handle)
              return {
                result: {
                  entry,
                  serialized,
                  clone: handle.clone(),
                  expected: {
                    epoch: entry.durableEpoch ?? serialized.epoch,
                    stateVersion: entry.durableVersion,
                  },
                  mutations: entry.mutations,
                },
                persist: false,
              }
            },
          })
          let staged: { state: Uint8Array; record: PendingAppFrame } | undefined
          let writeAttempted = false
          let committed = false
          let result: T
          try {
            try {
              result = await fn(captured.clone, async (state, record) => {
                staged = { state, record }
              })
            } catch (error) {
              try {
                this.#onAppOpenFailure?.call(this.#params.facade, { groupID, error })
              } catch {}
              throw error
            }
            if (staged == null) return result
            const store = await this.#params.core.scopes.store(this.#params.core.scopes.base)
            this.throwIfUncertainOpen(groupID)
            writeAttempted = true
            const saved = await store.saveOpened({
              groupID,
              serialized: { ...captured.serialized, mlsState: staged.state },
              stateVersion: captured.expected.stateVersion + 1,
              expected: captured.expected,
              record: staged.record,
            })
            if (!saved) throw new OpenCASConflictError()
            committed = true
          } catch (error) {
            if (writeAttempted && !committed) {
              if (
                !(error instanceof OpenCASConflictError) &&
                this.#params.core.entries.get(groupID) === captured.entry
              ) {
                captured.entry.uncertainOpen = {
                  epoch: captured.expected.epoch,
                  stateVersion: captured.expected.stateVersion + 1,
                }
                this.#params.receive.scheduleReceiveFlush(groupID, captured.entry)
              }
              let flushed = false
              try {
                endSave()
                await this.#flushDirtyAfterOpen(groupID, captured.entry)
                flushed = true
              } catch (recoveryError) {
                if (MLSErrors.isDirect(recoveryError, 'GROUP_STATE_MISMATCH')) throw recoveryError
                if (error instanceof OpenCASConflictError) throw recoveryError
                if (this.#params.core.entries.get(groupID) === captured.entry)
                  this.#params.receive.scheduleReceiveFlush(groupID, captured.entry)
              }
              if (flushed && this.#params.core.entries.get(groupID) === captured.entry)
                this.#params.facade.invalidate(groupID)
              if (error instanceof OpenCASConflictError) continue
            }
            throw error
          }
          let published: boolean
          try {
            published = await this.#params.mutations.runLocked({
              groupID,
              entry: captured.entry,
              fn: async () => {
                if (
                  this.#params.core.entries.get(groupID) === captured.entry &&
                  captured.entry.mutations === captured.mutations
                ) {
                  return this.#params.snapshots.publishCommitted(groupID, {
                    handle: captured.clone,
                    version: {
                      epoch: captured.serialized.epoch,
                      stateVersion: captured.expected.stateVersion + 1,
                    },
                  })
                }
                return false
              },
            })
          } catch (error) {
            try {
              endSave()
              await this.#flushDirtyAfterOpen(groupID, captured.entry)
            } catch (recoveryError) {
              if (MLSErrors.isDirect(recoveryError, 'GROUP_STATE_MISMATCH')) throw recoveryError
            } finally {
              if (this.#params.core.entries.get(groupID) === captured.entry)
                this.#params.facade.invalidate(groupID)
            }
            throw error
          }
          if (!published) {
            try {
              endSave()
              await this.#flushDirtyAfterOpen(groupID, captured.entry)
            } finally {
              if (this.#params.core.entries.get(groupID) === captured.entry)
                this.#params.facade.invalidate(groupID)
            }
          }
          return result
        } finally {
          endSave()
        }
      }
      throw new GroupHandleConflictError(groupID)
    } finally {
      this.#openStaging.delete(groupID)
    }
  }

  throwIfUncertainOpen(groupID: string): void {
    if (this.#params.core.entries.get(groupID)?.uncertainOpen != null)
      throw new GroupStateUncertainError(groupID)
  }

  async resolveUncertainOpen(groupID: string, entry: Entry<TScope>): Promise<void> {
    const pending = entry.uncertainOpen
    if (pending == null || this.#params.core.entries.get(groupID) !== entry) return
    if (entry.uncertainOpenRead != null) return entry.uncertainOpenRead
    const read = (async () => {
      try {
        const store = await this.#params.core.scopes.store(this.#params.core.scopes.base)
        await store.get(groupID)
        if (this.#params.core.entries.get(groupID) !== entry || entry.uncertainOpen !== pending)
          return
        if (entry.receiverDirty > 0) await this.#flushDirtyAfterOpen(groupID, entry)
        entry.uncertainOpen = null
        entry.uncertainOpenDelay = RECEIVE_FLUSH_MS
        this.#params.facade.invalidate(groupID)
      } catch (error) {
        pending.failure = { error }
        if (this.#params.core.entries.get(groupID) === entry && entry.uncertainOpen === pending) {
          entry.uncertainOpenDelay = Math.min(entry.uncertainOpenDelay * 2, 15_000)
          this.#params.receive.scheduleReceiveFlush(groupID, entry)
        }
        this.#params.core.logger.warn('uncertain durable open status read failed', {
          groupID,
          error,
        })
      }
    })()
    entry.uncertainOpenRead = read
    this.#uncertainReads.add(read)
    try {
      await read
    } finally {
      this.#uncertainReads.delete(read)
      if (entry.uncertainOpenRead === read) entry.uncertainOpenRead = null
    }
  }

  async #flushDirtyAfterOpen(groupID: string, entry: Entry<TScope>): Promise<void> {
    if (this.#params.core.entries.get(groupID) !== entry || entry.receiverDirty === 0) return
    if (entry.receiverFlush != null) {
      try {
        await entry.receiverFlush
      } catch (error) {
        if (MLSErrors.isDirect(error, 'GROUP_STATE_MISMATCH')) throw error
      }
    }
    let release: (() => void) | undefined
    for (;;) {
      const endSave = await this.#params.mutations.beginBackgroundSave(groupID)
      try {
        const captured = await this.#params.mutations.runLocked({
          groupID,
          entry,
          fn: async () => {
            if (this.#params.core.entries.get(groupID) !== entry || entry.receiverDirty === 0)
              return null
            if (entry.writeGate != null) return { wait: entry.writeGate }
            let finish: () => void = () => {}
            entry.writeGate = new Promise<void>((resolve) => {
              finish = resolve
            })
            release = () => {
              entry.writeGate = null
              finish()
            }
            return { serialized: serializeGroupState(entry.handle as GroupHandle) }
          },
        })
        if (captured == null) return
        if ('wait' in captured) {
          endSave()
          await captured.wait
          continue
        }
        try {
          const store = await this.#params.core.scopes.store(this.#params.core.scopes.base)
          for (let attempt = 0; attempt < 8; attempt++) {
            const row = await store.get(groupID)
            if (row == null || row.deleted || storedEpoch(row) !== captured.serialized.epoch) return
            const merged = this.#params.receive.mergeReceiveState({
              groupID,
              durable: row.serialized,
              volatile: captured.serialized.mlsState,
            })
            const saved = await store.save({
              groupID,
              serialized: merged,
              stateVersion: row.stateVersion + 1,
              expected: { epoch: storedEpoch(row), stateVersion: row.stateVersion },
            })
            if (saved) return
          }
          throw new GroupHandleConflictError(groupID)
        } finally {
          release?.()
        }
      } finally {
        endSave()
      }
    }
  }
}
