import {
  type GroupHandle,
  type GroupStateMismatchError,
  MLSErrors,
  mergeReceiveState,
  type SerializedGroupState,
} from '@kumiai/mls'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryMutations } from './registry-mutations.js'
import {
  type Entry,
  GroupHandleConflictError,
  GroupHandleRegistryDisposedError,
  type MergeReceiveStateParams,
  RECEIVE_FLUSH_FRAMES,
  RECEIVE_FLUSH_MS,
  type ReceiveFlushScheduler,
  type ReceiveFn,
  type ScheduledTask,
} from './registry-types.js'

export type RegistryReceiveParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'flushReceives' | 'invalidate' | 'reportStateMismatch'>
  mutations: RegistryMutations<TScope>
  core: RegistryCore<TScope>
  durableOpen: RegistryDurableOpen<TScope>
  scheduleReceiveFlush: ReceiveFlushScheduler | undefined
}

export class RegistryReceive<TScope> {
  #params: RegistryReceiveParams<TScope>
  #receiverWrites: Set<Promise<void>> = new Set()
  #scheduleReceiveFlushTask: (
    callback: () => void | Promise<void>,
    delayMs: number,
  ) => ScheduledTask

  constructor(params: RegistryReceiveParams<TScope>) {
    this.#params = params
    this.#scheduleReceiveFlushTask =
      params.scheduleReceiveFlush ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs)
        return { cancel: () => clearTimeout(timer) }
      })
  }

  get receiverWrites() {
    return this.#receiverWrites
  }

  get scheduleReceiveFlushTask() {
    return this.#scheduleReceiveFlushTask
  }

  async withReceiveHandle<T>(groupID: string, fn: ReceiveFn<T>): Promise<T> {
    const { core } = this.#params
    const deadline = core.runtime.monotonicNow() + core.mutexTimeoutMs
    for (;;) {
      const received = await this.#receiveOnce(groupID, fn)
      if (received != null) return received.result
      if (core.runtime.monotonicNow() >= deadline) throw new GroupHandleConflictError(groupID)
    }
  }

  #receiveOnce<T>(groupID: string, fn: ReceiveFn<T>): Promise<{ result: T } | null> {
    return this.#params.mutations.withLockedHandle({
      groupID,
      fn: async (entry) => {
        entry.mutations++
        const handle = entry.handle as GroupHandle
        const before = handle.receiveGenerations()
        const unusedBefore = handle.receiveUnusedGenerations()
        const outcome = await fn(handle)
        if (this.#params.core.disposed) throw new GroupHandleRegistryDisposedError()
        if (this.#params.core.entries.get(groupID) !== entry || entry.handle !== handle)
          return { result: null, persist: false }
        const { result, accepted } = 'finish' in outcome ? outcome.finish() : outcome
        if (accepted > 0) {
          entry.receiverDirty += accepted
          const unusedAfter = handle.receiveUnusedGenerations()
          for (const [leaf, generations] of unusedBefore) {
            for (const generation of generations) {
              if (unusedAfter.get(leaf)?.has(generation)) continue
              let spent = entry.receiverSpentGenerations.get(leaf)
              if (spent == null) {
                spent = new Set()
                entry.receiverSpentGenerations.set(leaf, spent)
              }
              spent.add(generation)
            }
          }
          for (const [leaf, next] of handle.receiveGenerations()) {
            const previous = before.get(leaf) ?? 0
            if (next <= previous) continue
            const range = entry.receiverGenerationRanges.get(leaf)
            entry.receiverGenerationRanges.set(leaf, {
              from: Math.min(range?.from ?? previous, previous),
              to: Math.max(range?.to ?? next - 1, next - 1),
            })
          }
          if (entry.receiverDirty - entry.receiverFlushing >= RECEIVE_FLUSH_FRAMES) {
            void this.#params.facade.flushReceives(groupID).catch(() => {})
          } else {
            this.scheduleReceiveFlush(groupID, entry)
          }
        }
        return { result: { result }, persist: false }
      },
    })
  }

  scheduleReceiveFlush(groupID: string, entry: Entry<TScope>): void {
    if (entry.receiverTimer != null || this.#params.core.disposed) return
    entry.receiverTimer = this.#scheduleReceiveFlushTask.call(
      this.#params.facade,
      () => {
        entry.receiverTimer = null
        if (entry.uncertainOpen != null)
          return this.#params.durableOpen.resolveUncertainOpen(groupID, entry)
        return this.#params.facade.flushReceives(groupID).catch(() => {})
      },
      entry.uncertainOpen == null ? RECEIVE_FLUSH_MS : entry.uncertainOpenDelay,
    )
  }

  async flushReceives(groupID: string): Promise<void> {
    const entry = this.#params.core.entries.get(groupID)
    if (entry == null) return
    if (entry.receiverTimer != null) {
      entry.receiverTimer.cancel()
      entry.receiverTimer = null
    }
    if (entry.uncertainOpen != null) {
      this.scheduleReceiveFlush(groupID, entry)
      return
    }
    if (entry.receiverFlush != null) {
      return await entry.receiverFlush
    }
    if (entry.receiverDirty === 0) return
    const drain = this.#drainReceives(groupID, entry)
    entry.receiverFlush = drain
    this.#receiverWrites.add(drain)
    try {
      await drain
    } catch (error) {
      this.#params.core.logger.error('persist: receiver MLS state failed', { groupID, error })
      throw error
    } finally {
      this.#receiverWrites.delete(drain)
      entry.receiverFlushing = 0
      entry.receiverFlush = null
      if (entry.receiverDirty > 0 && this.#params.core.entries.get(groupID) === entry) {
        this.scheduleReceiveFlush(groupID, entry)
      }
    }
  }

  async #drainReceives(groupID: string, entry: Entry<TScope>): Promise<void> {
    while (entry.receiverDirty > 0 && this.#params.core.entries.get(groupID) === entry) {
      await this.#params.mutations.writesReleased(groupID)
      if (entry.writeGate != null) await entry.writeGate
      if (entry.intent != null) await entry.intent.settled
      if (this.#params.core.entries.get(groupID) !== entry) return
      if (entry.receiverTimer != null) {
        entry.receiverTimer.cancel()
        entry.receiverTimer = null
      }
      let included = 0
      let includedGenerations = new Map<number, number>()
      let includedSpentGenerations = new Map<number, Set<number>>()
      await this.#params.mutations.withLockedHandle({
        groupID,
        fn: async (current) => {
          if (
            current !== entry ||
            this.#params.core.entries.get(groupID) !== entry ||
            entry.intent != null
          )
            return { result: undefined, persist: false }
          included = entry.receiverDirty
          entry.receiverFlushing = included
          includedGenerations = (entry.handle as GroupHandle).receiveGenerations()
          includedSpentGenerations = new Map(
            [...entry.receiverSpentGenerations].map(([leaf, generations]) => [
              leaf,
              new Set(generations),
            ]),
          )
          return { result: undefined, persist: included > 0 }
        },
        keepOnPersistError: true,
      })
      entry.receiverDirty = Math.max(0, entry.receiverDirty - included)
      for (const [leaf, generations] of includedSpentGenerations) {
        const pending = entry.receiverSpentGenerations.get(leaf)
        if (pending == null) continue
        for (const generation of generations) pending.delete(generation)
        if (pending.size === 0) entry.receiverSpentGenerations.delete(leaf)
      }
      for (const [leaf, range] of entry.receiverGenerationRanges) {
        const persistedNext = includedGenerations.get(leaf)
        if (persistedNext == null) continue
        if (range.to < persistedNext) entry.receiverGenerationRanges.delete(leaf)
        else range.from = Math.max(range.from, persistedNext)
      }
    }
  }

  mergeReceiveState({ groupID, durable, volatile }: MergeReceiveStateParams): SerializedGroupState {
    try {
      return mergeReceiveState(durable, volatile)
    } catch (error) {
      if (MLSErrors.isDirect(error, 'GROUP_STATE_MISMATCH')) {
        const entry = this.#params.core.entries.get(groupID)
        if (entry != null) entry.uncertainOpen = null
        this.#params.facade.invalidate(groupID)
        this.#params.facade.reportStateMismatch({
          groupID,
          field: (error as GroupStateMismatchError).field,
        })
      }
      throw error
    }
  }
}
