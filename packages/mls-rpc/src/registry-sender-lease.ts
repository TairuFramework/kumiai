import { type GroupHandle, serializeGroupState } from '@kumiai/mls'

import type { GroupHandleRegistry } from './group-handle-registry.js'
import type { RegistryCore } from './registry-core.js'
import type { RegistryDurableOpen } from './registry-durable-open.js'
import type { RegistryMutations } from './registry-mutations.js'
import {
  type AwaitRowOwnerParams,
  createStaleStateError,
  type EncryptMessageParams,
  GroupHandleConflictError,
  MissingGroupMLSStateError,
  type ObservedSenderMarkParams,
  type RenewSenderLeaseParams,
  SENDER_LEASE_RENEW_BELOW,
  SENDER_LEASE_RETRIES,
  SENDER_LEASE_SIZE,
  SENDER_PERMIT,
  type SenderEpochParams,
  SenderLeaseRequiredError,
  SenderLeaseSupersededError,
  type SenderRecord,
  type SenderStateSnapshotParams,
  storedEpoch,
  type TakeGenerationParams,
} from './registry-types.js'

export type RegistrySenderLeaseParams<TScope> = {
  facade: Pick<GroupHandleRegistry<TScope>, 'invalidate' | 'flushReceives'>
  mutations: RegistryMutations<TScope>
  core: RegistryCore<TScope>
  durableOpen: RegistryDurableOpen<TScope>
}

export class RegistrySenderLease<TScope> {
  #params: RegistrySenderLeaseParams<TScope>
  #records: Map<string, SenderRecord> = new Map()

  constructor(params: RegistrySenderLeaseParams<TScope>) {
    this.#params = params
  }

  observe({ groupID, epoch, hwm }: ObservedSenderMarkParams): void {
    const record = this.#recordOf({ groupID, epoch })
    if (record == null || hwm <= record.mark) return
    record.mark = hwm
    record.next = Math.max(record.next, hwm)
  }

  releaseUnused(groupID: string): void {
    if (this.#records.get(groupID)?.limit === 0) this.#records.delete(groupID)
  }

  restoredSenderTarget({ groupID, epoch, hwm }: ObservedSenderMarkParams): number {
    const record = this.#records.get(groupID)
    if (record?.epoch !== epoch) return hwm
    return hwm > record.mark ? Math.max(record.next, hwm) : record.next
  }

  #recordOf({ groupID, epoch }: SenderEpochParams): SenderRecord | null {
    const held = this.#records.get(groupID)
    if (held?.epoch === epoch) return held
    if (held != null && held.epoch > epoch) return null
    const record = { epoch, next: 0, limit: 0, mark: 0 }
    this.#records.set(groupID, record)
    return record
  }

  #take({ groupID, entry, handle }: TakeGenerationParams<TScope>): number | null {
    if (this.#params.core.entries.get(groupID) !== entry || entry.handle !== handle) return null
    const epoch = Number(handle.epoch)
    const record = this.#recordOf({ groupID, epoch })
    if (record == null) throw new GroupHandleConflictError(groupID)
    const generation = Math.max(record.next, handle.senderGeneration())
    if (record.limit - generation < SENDER_LEASE_RENEW_BELOW)
      throw new SenderLeaseRequiredError({
        epoch,
        current: generation,
        expectedHWM: record.mark,
      })
    record.next = generation + 1
    return generation
  }

  async encrypt({ groupID, ...message }: EncryptMessageParams): Promise<Uint8Array> {
    let retries = 0
    for (;;) {
      try {
        const frame = await this.#params.mutations.withLockedHandle({
          groupID,
          fn: async (entry) => {
            const handle = entry.handle as GroupHandle
            await handle.advanceSenderGeneration({ target: 0 })
            const generation = this.#take({ groupID, entry, handle })
            if (generation == null) return { result: null, persist: false }
            entry.mutations++
            await handle.advanceSenderGeneration({ target: generation })
            if (handle.senderGeneration() !== generation)
              throw new Error(`Sender generation was not prepared for group ${groupID}`)
            const frame = await handle.encrypt({ ...message, permit: SENDER_PERMIT })
            if (handle.senderGeneration() !== generation + 1)
              throw new Error(`Sender generation changed during encryption for group ${groupID}`)
            return { result: frame, persist: false }
          },
        })
        if (frame != null) return frame
      } catch (error) {
        if (!(error instanceof SenderLeaseRequiredError)) throw error
        const entry = this.#params.core.entries.get(groupID)
        if (entry == null) continue
        const { epoch, expectedHWM } = error.reservation
        const held = this.#records.get(groupID)
        if (held?.epoch === epoch && held.mark > expectedHWM) continue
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
          await this.#awaitRowOwner({ groupID, entry, conflict })
          if (
            this.#params.core.entries.get(groupID) === entry &&
            entry.intent == null &&
            entry.receiverDirty === 0 &&
            !this.#params.durableOpen.openStaging.has(groupID)
          ) {
            this.#params.facade.invalidate(groupID)
          }
        } else if (!renewed && retries >= SENDER_LEASE_RETRIES)
          throw new SenderLeaseSupersededError('Sender lease superseded', { cause: error })
        if (!renewed) retries++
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
    let hwm: number | null
    try {
      hwm = await store.reserveSenderGenerations({
        groupID,
        epoch: reservation.epoch,
        current: reservation.current,
        size: SENDER_LEASE_SIZE,
        expectedHWM: reservation.expectedHWM,
        senderState,
      })
    } catch (error) {
      const stored = await store.get(groupID).then(
        (row) => ({ row }),
        () => null,
      )
      if (stored == null) throw error
      const { row } = stored
      if (row == null || row.deleted) throw new MissingGroupMLSStateError(groupID, { cause: error })
      if (storedEpoch(row) !== reservation.epoch)
        throw createStaleStateError(groupID, { cause: error })
      throw error
    }
    if (hwm != null) {
      const record = this.#recordOf({ groupID, epoch: reservation.epoch })
      if (record != null) {
        record.next = Math.max(record.next, reservation.current)
        record.limit = Math.max(record.limit, hwm)
        record.mark = Math.max(record.mark, hwm)
      }
      return true
    }
    const row = await store.get(groupID)
    if (row == null || row.deleted || storedEpoch(row) !== reservation.epoch) {
      if (this.#params.core.entries.get(groupID) === entry) this.#params.facade.invalidate(groupID)
      return false
    }
    this.observe({ groupID, epoch: reservation.epoch, hwm: row.senderGenerationHWM })
    if (row.senderGenerationHWM <= reservation.expectedHWM)
      throw new Error(`Sender lease reservation changed without an advance for group ${groupID}`)
    return false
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
}
