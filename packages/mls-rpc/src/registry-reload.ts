import { hasCategory } from '@sozai/error'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryMutations } from './registry-mutations.js'
import type { RegistryReceive } from './registry-receive.js'
import type { RegistrySnapshots } from './registry-snapshots.js'
import {
  type Entry,
  GroupHandleConflictError,
  GroupHandleLockedError,
  RECEIVE_FLUSH_MS,
} from './registry-types.js'

export type GroupReload = { dropped: Promise<void> }

export type RegistryReloadParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'flushReceives'>
  core: RegistryCore<TScope>
  durableOpen: RegistryDurableOpen<TScope>
  mutations: RegistryMutations<TScope>
  receive: RegistryReceive<TScope>
  snapshots: RegistrySnapshots<TScope>
}
type RetireParams<TScope> = { groupID: string; entry: Entry<TScope> }

function isRetryable(error: unknown): boolean {
  return (
    hasCategory(error, 'unavailable', 'outcomeUnknown') ||
    error instanceof GroupHandleConflictError ||
    error instanceof GroupHandleLockedError
  )
}

export class RegistryReload<TScope> {
  #params: RegistryReloadParams<TScope>
  #disposed = Promise.withResolvers<void>()

  constructor(params: RegistryReloadParams<TScope>) {
    this.#params = params
  }

  dispose(): void {
    this.#disposed.resolve()
  }

  reload(groupID: string): GroupReload {
    const { core, snapshots } = this.#params
    const entry = core.entries.get(groupID)
    if (entry == null) snapshots.forget(groupID)
    if (entry == null || core.disposed) return { dropped: Promise.resolve() }
    if (!entry.active && this.#drop({ groupID, entry })) return { dropped: Promise.resolve() }
    if (entry.retirement == null) {
      const retirement = Promise.race([this.#retire({ groupID, entry }), this.#disposed.promise])
      entry.retirement = retirement
      retirement.catch(() => {
        entry.retirement = null
      })
    }
    return { dropped: entry.retirement }
  }

  #isCurrent({ groupID, entry }: RetireParams<TScope>): boolean {
    return !this.#params.core.disposed && this.#params.core.entries.get(groupID) === entry
  }

  #drop({ groupID, entry }: RetireParams<TScope>): boolean {
    if (!this.#isCurrent({ groupID, entry })) return true
    if (
      entry.intent != null ||
      entry.uncertainOpen != null ||
      entry.writeGate != null ||
      entry.receiverDirty > 0 ||
      entry.receiverFlush != null ||
      this.#params.durableOpen.openStaging.has(groupID)
    )
      return false
    this.#params.snapshots.forget(groupID)
    return true
  }

  async #retire(params: RetireParams<TScope>): Promise<void> {
    const { groupID, entry } = params
    const { durableOpen, facade, mutations } = this.#params
    if (entry.uncertainOpen != null) entry.uncertainOpen.failure = undefined
    while (this.#isCurrent(params)) {
      try {
        if (entry.intent != null) await entry.intent.settled
        else if (entry.uncertainOpen != null) {
          if (entry.uncertainOpen.failure != null) throw entry.uncertainOpen.failure.error
          await this.#pause()
        } else if (durableOpen.openStaging.has(groupID)) await durableOpen.openTails.get(groupID)
        else if (entry.writeGate != null) await entry.writeGate
        else if (entry.receiverDirty > 0 || entry.receiverFlush != null)
          await facade.flushReceives(groupID)
        else await mutations.runLocked({ groupID, entry, fn: async () => this.#drop(params) })
      } catch (error) {
        if (!this.#isCurrent(params)) return
        if (!isRetryable(error)) throw error
        await this.#pause()
      }
    }
  }

  async #pause(): Promise<void> {
    const elapsed = Promise.withResolvers<void>()
    const task = this.#params.receive.scheduleReceiveFlushTask(elapsed.resolve, RECEIVE_FLUSH_MS)
    await Promise.race([elapsed.promise, this.#disposed.promise])
    task.cancel()
  }
}
