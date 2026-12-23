import { type GroupHandle, serializeGroupState } from '@kumiai/mls'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryMutations } from './registry-mutations.js'
import {
  type AwaitRowOwnerParams,
  GroupHandleConflictError,
  type RenewSenderLeaseParams,
  type RestoredSenderTargetParams,
  SENDER_LEASE_RENEW_BELOW,
  SENDER_LEASE_RETRIES,
  SENDER_LEASE_SIZE,
  type SenderFloor,
  SenderLeaseRequiredError,
  SenderLeaseSupersededError,
  type SenderStateSnapshotParams,
  storedEpoch,
} from './registry-types.js'

export type RegistrySenderLeaseParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'invalidate' | 'flushReceives' | 'readHandle'>
  mutations: RegistryMutations<TScope>
  core: RegistryCore<TScope>
  durableOpen: RegistryDurableOpen<TScope>
}

export class RegistrySenderLease<TScope> {
  #params: RegistrySenderLeaseParams<TScope>
  #senderFloors: Map<string, SenderFloor> = new Map()

  constructor(params: RegistrySenderLeaseParams<TScope>) {
    this.#params = params
  }

  get senderFloors() {
    return this.#senderFloors
  }

  async withSenderHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<T>): Promise<T> {
    let retries = 0
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#params.mutations.withLockedHandle({
          groupID,
          fn: async (entry) => {
            const handle = entry.handle as GroupHandle
            const epoch = Number(handle.epoch)
            const floor = this.#senderFloors.get(groupID)
            if (floor?.epoch === epoch && handle.senderGeneration() < floor.generation) {
              await handle.advanceSenderGeneration({ target: floor.generation })
            }
            const current = handle.senderGeneration()
            const lease = entry.senderLease
            if (
              lease == null ||
              lease.epoch !== epoch ||
              lease.hwm - current < SENDER_LEASE_RENEW_BELOW
            ) {
              throw new SenderLeaseRequiredError({
                epoch,
                current,
                expectedHWM: lease?.epoch === epoch ? lease.hwm : 0,
              })
            }
            entry.mutations++
            const reserved = { epoch, hwm: lease.hwm, generation: lease.hwm }
            this.#senderFloors.set(groupID, reserved)
            let failed = true
            try {
              const result = await fn(handle)
              failed = false
              return { result, persist: false }
            } finally {
              if (
                this.#senderFloors.get(groupID) === reserved &&
                this.#params.core.entries.get(groupID) === entry
              )
                this.#senderFloors.set(groupID, {
                  ...reserved,
                  generation: handle.senderGeneration() + (failed ? 1 : 0),
                })
            }
          },
        })
      } catch (error) {
        if (error instanceof SenderLeaseRequiredError) {
          const entry = this.#params.core.entries.get(groupID)
          if (entry == null) continue
          const { epoch, expectedHWM } = error.reservation
          if (entry.senderLease?.epoch === epoch && entry.senderLease.hwm > expectedHWM) {
            continue
          }
          const renewal =
            entry.senderRenewal ??
            this.#renewSenderLease({ groupID, entry, reservation: error.reservation })
          entry.senderRenewal = renewal
          let renewed = false
          let conflict: GroupHandleConflictError | null = null
          try {
            renewed = await renewal
          } catch (renewalError) {
            if (
              !(renewalError instanceof GroupHandleConflictError) ||
              retries >= SENDER_LEASE_RETRIES
            )
              throw renewalError
            conflict = renewalError
          } finally {
            if (entry.senderRenewal === renewal) entry.senderRenewal = null
          }
          if (conflict != null) {
            retries++
            await this.#awaitRowOwner({ groupID, entry, conflict })
            if (
              this.#params.core.entries.get(groupID) === entry &&
              entry.intent == null &&
              entry.receiverDirty === 0 &&
              !this.#params.durableOpen.openStaging.has(groupID)
            ) {
              this.#params.facade.invalidate(groupID)
            }
            continue
          }
          if (!renewed) {
            if (retries < SENDER_LEASE_RETRIES) {
              retries++
              continue
            }
            throw new SenderLeaseSupersededError('Sender lease superseded', { cause: error })
          }
          continue
        }
        if (!(error instanceof SenderLeaseSupersededError) || attempt > 0) throw error
        this.#params.facade.invalidate(groupID)
      }
    }
  }

  async awaitRowOwner(groupID: string): Promise<void> {
    await this.#awaitRowOwner({
      groupID,
      entry: this.#params.core.entries.get(groupID),
      conflict: new GroupHandleConflictError(groupID),
    })
  }

  async #awaitRowOwner({ groupID, entry, conflict }: AwaitRowOwnerParams<TScope>): Promise<void> {
    const owners = [
      entry?.intent?.settled,
      this.#params.durableOpen.openStaging.has(groupID)
        ? this.#params.durableOpen.openTails.get(groupID)
        : undefined,
    ].filter((owner) => owner != null)
    if (owners.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(owners),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict), this.#params.core.mutexTimeoutMs)
        }),
      ])
    } finally {
      if (timer != null) clearTimeout(timer)
    }
  }

  async #renewSenderLease({
    groupID,
    entry,
    reservation,
  }: RenewSenderLeaseParams<TScope>): Promise<boolean> {
    if (entry.intent != null) throw new GroupHandleConflictError(groupID)
    await this.#params.facade.flushReceives(groupID)
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    if (this.#params.core.entries.get(groupID) !== entry) return false
    const senderState = await this.#params.mutations.runLocked({
      groupID,
      entry,
      fn: async () => this.#senderStateSnapshot({ groupID, entry, epoch: reservation.epoch }),
    })
    const store = await this.#params.core.scopes.store(this.#params.core.scopes.base)
    this.#params.durableOpen.throwIfUncertainOpen(groupID)
    const hwm = await store.reserveSenderGenerations({
      groupID,
      epoch: reservation.epoch,
      current: reservation.current,
      size: SENDER_LEASE_SIZE,
      expectedHWM: reservation.expectedHWM,
      senderState,
    })
    if (hwm == null) {
      const row = await store.get(groupID)
      const localHWM = entry.senderLease?.epoch === reservation.epoch ? entry.senderLease.hwm : 0
      if (
        row != null &&
        !row.deleted &&
        storedEpoch(row) === reservation.epoch &&
        row.senderGenerationHWM <= localHWM &&
        localHWM > reservation.expectedHWM
      ) {
        return true
      }
      if (
        row != null &&
        !row.deleted &&
        storedEpoch(row) === reservation.epoch &&
        row.senderGenerationHWM > localHWM
      ) {
        if (this.#params.core.entries.get(groupID) === entry)
          this.#params.facade.invalidate(groupID)
        return false
      }
      throw new Error(`Sender lease reservation changed without an advance for group ${groupID}`)
    }
    await this.#params.facade.readHandle({
      groupID,
      fn: (handle) => {
        if (Number(handle.epoch) !== reservation.epoch) return
        if (this.#params.core.entries.get(groupID) === entry)
          entry.senderLease = { epoch: reservation.epoch, hwm }
        const floor = this.#senderFloors.get(groupID)
        this.#senderFloors.set(groupID, {
          epoch: reservation.epoch,
          hwm,
          generation:
            floor?.epoch === reservation.epoch
              ? Math.max(floor.generation, reservation.current)
              : reservation.current,
        })
      },
    })
    return true
  }

  #senderStateSnapshot({
    groupID,
    entry,
    epoch,
  }: SenderStateSnapshotParams<TScope>):
    | { mlsState: Uint8Array; stateVersion: number }
    | undefined {
    const handle = entry.handle
    if (
      handle == null ||
      this.#params.core.entries.get(groupID) !== entry ||
      entry.intent != null ||
      entry.writeGate != null ||
      entry.receiverDirty > 0 ||
      entry.receiverFlush != null ||
      entry.uncertainOpen != null ||
      entry.durableEpoch !== epoch ||
      Number(handle.epoch) !== epoch
    ) {
      return undefined
    }
    return { mlsState: serializeGroupState(handle).mlsState, stateVersion: entry.durableVersion }
  }

  restoredSenderTarget({ groupID, epoch, hwm }: RestoredSenderTargetParams): number {
    const floor = this.#senderFloors.get(groupID)
    return floor?.epoch === epoch && floor.hwm === hwm ? floor.generation : hwm
  }
}
