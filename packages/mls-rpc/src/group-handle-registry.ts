import type { CryptoProvider } from '@kokuin/crypto'
import { normalizeDID } from '@kokuin/token'
import {
  DEVICE_ENTRY_TYPE,
  type DeviceValue,
  type GroupAnchor,
  type GroupHandle,
  type GroupHandleEvents,
  GroupStateMismatchError,
  type LeafBinding,
  LeafLapsedError,
  type LedgerEntryResolver,
  type LedgerEntrySink,
  type LedgerLogEntry,
  mergeReceiveState,
  type RosterState,
  readGroupAnchor,
  restoreGroupState,
  revocationOf,
  type SendAdmission,
  type SerializedGroupState,
  serializeGroupState,
} from '@kumiai/mls'
import type { PendingAppFrame } from '@kumiai/rpc'
import { createMutex, type Mutex } from '@sozai/async'
import { EventEmitter } from '@sozai/event'
import type { Logger } from '@sozai/log'
import { getLogger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { DecryptFailure } from './encryptor.js'
import type {
  GroupStateHooks,
  GroupStatePrecondition,
  GroupStateSaveInfo,
  GroupStateScopes,
} from './group-state-scopes.js'
import type { GroupStateVersion, StoredGroupState } from './group-state-store.js'
import type { LedgerEntrySlot } from './mls.js'

export type ReceiveFlushScheduler = (
  callback: () => void | Promise<void>,
  delayMs: number,
) => ScheduledTask
export type OpenStagedFn<T> = (
  handle: GroupHandle,
  persistOpened: (state: Uint8Array, record: PendingAppFrame) => Promise<void>,
) => Promise<T>
export type WithHandleParams<T, TScope> = {
  groupID: string
  fn: (handle: GroupHandle, persist: (handle: GroupHandle) => Promise<void>) => Promise<T>
  scope?: TScope
}
export type ReadHandleParams<T, TScope> = {
  groupID: string
  fn: (handle: GroupHandle) => Promise<T> | T
  scope?: TScope
}
export type WithHandleReplacingParams<T, TScope> = {
  groupID: string
  fn: (
    handle: GroupHandle,
    persist: (handle: GroupHandle) => Promise<void>,
  ) => Promise<{ result: T; updated: GroupHandle }>
  scope?: TScope
}
export type InTransactionMutation<TScope> = {
  handle: GroupHandle
  scope: TScope
  expected: GroupStateVersion
}
export type WithHandleReplacingInTransactionParams<T, TScope> = {
  groupID: string
  scope: TScope
  fn: (
    mutation: InTransactionMutation<TScope>,
  ) => Promise<{ result: T; updated: GroupHandle; persist?: boolean }>
  options?: HandleCallOptions
}
export type IsPersistedEpochParams<TScope> = { groupID: string; epoch: number; scope: TScope }
export type ReplaceHandleParams<TScope> = {
  groupID: string
  handle: GroupHandle
  scope?: TScope
  requireNewerEpoch?: boolean
  precondition?: GroupStatePrecondition<TScope>
  guard?: (live: GroupHandle) => void | Promise<void>
}
export type DeleteHandleParams<TScope> = {
  groupID: string
  scope: TScope
  expected?: GroupStateVersion
  authoritativeHandle?: GroupHandle
}

type DurableMutation<TScope> = InTransactionMutation<TScope> & {
  persist: (handle: GroupHandle) => Promise<void>
}
type AwaitRowOwnerParams<TScope> = {
  groupID: string
  entry: Entry<TScope> | undefined
  conflict: GroupHandleConflictError
}
type RenewSenderLeaseParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  reservation: SenderLeaseReservation
}
type SenderStateSnapshotParams<TScope> = { groupID: string; entry: Entry<TScope>; epoch: number }
type DurableMutationParams<T, TScope> = {
  groupID: string
  scope: TScope
  fn: (
    mutation: DurableMutation<TScope>,
  ) => Promise<{ result: T; updated: GroupHandle; persist?: boolean }>
  options?: HandleCallOptions
}
type WithLockedHandleParams<T, TScope> = {
  groupID: string
  scope?: TScope
  fn: (entry: Entry<TScope>, scope: TScope) => Promise<{ result: T; persist: boolean }>
  keepOnPersistError?: boolean
}
type RunLockedParams<T, TScope> = { groupID: string; entry: Entry<TScope>; fn: () => Promise<T> }
type MergeReceiveStateParams = {
  groupID: string
  durable: SerializedGroupState
  volatile: Uint8Array
}
type PublishEpochParams = { groupID: string; handle: GroupHandle; members?: ReadonlySet<string> }
type RestoredSenderTargetParams = { groupID: string; epoch: number; hwm: number }
type RestoreSharedParams<TScope> = { scope: TScope; groupID: string; generation: number }
type InstallCommittedIntentParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  intent: TransactionIntent<TScope>
}
type LoadRequiredParams<TScope> = { scope: TScope; groupID: string; generation: number }
type LoadRowParams<TScope> = { scope: TScope; groupID: string; generation: number; yield?: false }
type PersistParams<TScope> = {
  scope: TScope
  groupID: string
  serialized: SerializedGroupState
  stateVersion: number
  expected: GroupStateVersion
  ledgerChanged?: boolean
  handle?: GroupHandle
}

export type StateMismatch = {
  groupID: string
  field: GroupStateMismatchError['field']
}

export class MissingGroupMLSStateError extends Error {
  get code() {
    return 'GROUP_MLS_STATE_MISSING'
  }
  constructor(groupID: string) {
    super(`No MLS state for group ${groupID}`)
    this.name = 'MissingGroupMLSStateError'
  }
}

export type HandleCallOptions = {
  entrySlot?: LedgerEntrySlot
  resolveLedgerEntries?: LedgerEntryResolver
  onLedgerEntries?: LedgerEntrySink
}

export type GroupHandleRegistryParams<TScope> = {
  runtime: Runtime
  crypto?: CryptoProvider
  onAppOpenFailure?: (failure: DecryptFailure) => void
  scopes: GroupStateScopes<TScope>
  hooks?: GroupStateHooks<TScope>
  logger?: Logger
  mutexTimeoutMs?: number
  scheduleMutexTimeout?: MutexTimeoutScheduler
  scheduleReceiveFlush?: ReceiveFlushScheduler
}

export type ScheduledTask = { cancel(): void }

const MUTEX_ACQUIRE_TIMEOUT_MS = 15_000
const SENDER_LEASE_SIZE = 64
const SENDER_LEASE_RENEW_BELOW = 16
const SENDER_LEASE_RETRIES = 3
const RECEIVE_FLUSH_MS = 250
const RECEIVE_FLUSH_FRAMES = 64
const DISPOSE_STATUS_TIMEOUT_MS = 500

class SenderLeaseSupersededError extends Error {}
type SenderLeaseReservation = { epoch: number; current: number; expectedHWM: number }
class SenderLeaseRequiredError extends Error {
  #reservation: SenderLeaseReservation

  constructor(reservation: SenderLeaseReservation) {
    super('Sender lease renewal required')
    this.#reservation = reservation
  }

  get reservation(): SenderLeaseReservation {
    return this.#reservation
  }
}

async function advanceRestoredSender(handle: GroupHandle, target: number): Promise<void> {
  if (!handle.canAdvanceSender) return
  try {
    await handle.advanceSenderGeneration({ target })
  } catch (error) {
    if (!(error instanceof LeafLapsedError)) throw error
  }
}

export type SeedParams<TScope> = {
  groupID: string
  handle: GroupHandle
  scope: TScope
  replace?: boolean
}

export type MutexTimeoutScheduler = (callback: () => void, delayMs: number) => { cancel(): void }

function scheduleTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const timer = setTimeout(callback, delayMs)
  return { cancel: () => clearTimeout(timer) }
}

type Entry<TScope> = {
  handle: GroupHandle | null
  mutex: Mutex
  senderLease: { epoch: number; hwm: number } | null
  senderRenewal: Promise<boolean> | null
  writeGate: Promise<void> | null
  intent: TransactionIntent<TScope> | null
  durableEpoch: number | null
  durableVersion: number
  receiverDirty: number
  receiverGenerationRanges: Map<number, { from: number; to: number }>
  receiverSpentGenerations: Map<number, Set<number>>
  receiverFlushing: number
  receiverTimer: ScheduledTask | null
  receiverFlush: Promise<void> | null
  uncertainOpen: { epoch: number; stateVersion: number } | null
  uncertainOpenRead: Promise<void> | null
  uncertainOpenDelay: number
  mutations: number
}

type AdoptionEvents = {
  revoked: GroupHandleEvents['deviceRevoked']
  beacons: Array<GroupHandleEvents['controllerBeaconChanged']>
}

type TransactionIntent<TScope> = {
  adoption: AdoptionEvents
  scope: TScope
  handle: GroupHandle
  epoch: number
  version: number
  deleted: boolean
  written: boolean
  invalid: boolean
  finish: () => void
  settled: Promise<void>
}

export class GroupHandleRegistryDisposedError extends Error {
  constructor() {
    super('Group handle registry is disposed')
    this.name = 'GroupHandleRegistryDisposedError'
  }
}

export class GroupHandleConflictError extends Error {
  constructor(groupID: string) {
    super(`MLS state persist was superseded for group ${groupID}; retry the operation`)
  }
}

export class GroupStateUncertainError extends Error {
  constructor(groupID: string) {
    super(`MLS state for group ${groupID} is uncertain; retry the operation`)
    this.name = 'GroupStateUncertainError'
  }
}

export class NoPublishedAdmissionError extends Error {
  constructor(groupID: string) {
    super(`No published MLS admission for group ${groupID}`)
    this.name = 'NoPublishedAdmissionError'
  }
}

class OpenCASConflictError extends Error {}

export type ControlSnapshot = {
  anchor: GroupAnchor | null
  roster: RosterState
  ledger: ReadonlyArray<LedgerLogEntry>
  bindings: ReadonlyMap<string, LeafBinding>
  revokedDIDs: ReadonlySet<string>
  terminalRevokedDIDs: ReadonlySet<string>
  memberLongForms: ReadonlyMap<string, string>
}

type PublishedControlSnapshot = {
  handle: GroupHandle
  roster: RosterState
  ledger: ReadonlyArray<LedgerLogEntry>
  epoch: bigint
  value: ControlSnapshot
}
type RestoredHandle = { handle: GroupHandle; stateVersion: number; senderHWM: number }
type SenderFloor = { epoch: number; hwm: number; generation: number }

export type RegistryHandleEvents = {
  [Event in keyof GroupHandleEvents]: { groupID: string; data: GroupHandleEvents[Event] }
}

export class GroupHandleRegistry<TScope> {
  #handleEvents = new EventEmitter<RegistryHandleEvents>()

  onHandleEvent<Event extends keyof RegistryHandleEvents>(
    name: Event,
    listener: (event: RegistryHandleEvents[Event]) => void,
  ): () => void {
    return this.#handleEvents.on(name, listener)
  }

  #adoptionDelta(
    before: { epoch: bigint; entries: Set<string> },
    after: GroupHandle,
  ): AdoptionEvents {
    const delta: AdoptionEvents = { revoked: [], beacons: [] }
    if (after.epoch <= before.epoch) return delta
    const prior = before.entries
    const revoked: GroupHandleEvents['deviceRevoked'] = []
    for (const held of after.ledger) {
      if (prior.has(held.entryID) || held.verified.entry.type !== DEVICE_ENTRY_TYPE) continue
      const entry = held.verified.entry
      const value = entry.value as DeviceValue
      if (value.op === 'revoke' || value.op === 'reset') {
        for (const effect of value.revoked ?? []) {
          const device = normalizeDID(effect.did)
          const record = revocationOf({ group: after, did: device })
          if (record != null) revoked.push({ device, ...record })
        }
      } else if (value.op === 'beacon' && value.logLength != null && value.headDigest != null) {
        delta.beacons.push({
          controller: normalizeDID(entry.subject),
          logLength: value.logLength,
          headDigest: value.headDigest,
        })
      }
    }
    delta.revoked = revoked
    return delta
  }

  #notifyAdopted(groupID: string, delta: AdoptionEvents): void {
    for (const data of delta.beacons)
      this.#handleEvents.fire('controllerBeaconChanged', { groupID, data })
    if (delta.revoked.length > 0)
      this.#handleEvents.fire('deviceRevoked', { groupID, data: delta.revoked })
  }

  #scopes: GroupStateScopes<TScope>
  #hooks: GroupStateHooks<TScope> | undefined
  #logger: Logger
  #entries: Map<string, Entry<TScope>> = new Map()
  #receiverWrites: Set<Promise<void>> = new Set()
  #uncertainReads: Set<Promise<void>> = new Set()
  #scheduleReceiveFlushTask: (
    callback: () => void | Promise<void>,
    delayMs: number,
  ) => ScheduledTask
  #disposed = false
  #controlSnapshots: Map<string, PublishedControlSnapshot> = new Map()
  #committedAbsent: Set<string> = new Set()
  #publishedVersions: Map<string, GroupStateVersion> = new Map()
  #epochs: Map<string, number> = new Map()
  #admissions: Map<string, SendAdmission> = new Map()
  #unavailableEpochs: Set<string> = new Set()
  #stateMismatchListeners: Set<(mismatch: StateMismatch) => void> = new Set()
  #decryptFailureListeners: Set<(failure: DecryptFailure) => void> = new Set()
  #epochListeners: Set<(groupID: string, epoch: number, members?: ReadonlySet<string>) => void> =
    new Set()
  #lineages: Map<string, number> = new Map()
  #displacedListeners: Set<(groupID: string) => void> = new Set()
  #runtime: Runtime
  #mutexTimeoutMs: number
  #scheduleMutexTimeout: MutexTimeoutScheduler
  #generations: Map<string, number> = new Map()
  #senderFloors: Map<string, SenderFloor> = new Map()
  #restoring: Map<string, { scope: TScope; generation: number; promise: Promise<RestoredHandle> }> =
    new Map()
  #onAppOpenFailure: GroupHandleRegistryParams<TScope>['onAppOpenFailure']
  #crypto: CryptoProvider | undefined
  #openTails = new Map<string, Promise<void>>()
  #openStaging = new Set<string>()

  constructor(params: GroupHandleRegistryParams<TScope>) {
    this.#hooks = params.hooks
    this.#runtime = params.runtime
    this.#crypto = params.crypto
    this.#onAppOpenFailure = params.onAppOpenFailure
    this.#scopes = params.scopes
    this.#logger = params.logger ?? getLogger(['kumiai', 'mls-rpc', 'group-handle-registry'])
    this.#mutexTimeoutMs = params.mutexTimeoutMs ?? MUTEX_ACQUIRE_TIMEOUT_MS
    this.#scheduleMutexTimeout = params.scheduleMutexTimeout ?? scheduleTimer
    this.#scheduleReceiveFlushTask =
      params.scheduleReceiveFlush ??
      ((callback, delayMs) => {
        const timer = setTimeout(callback, delayMs)
        return { cancel: () => clearTimeout(timer) }
      })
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
        const captured = await this.#withLockedHandle({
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
              this.#onAppOpenFailure?.({ groupID, error })
            } catch {}
            throw error
          }
          if (staged == null) return result
          const store = await this.#scopes.store(this.#scopes.base)
          this.#throwIfUncertainOpen(groupID)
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
              this.#entries.get(groupID) === captured.entry
            ) {
              captured.entry.uncertainOpen = {
                epoch: captured.expected.epoch,
                stateVersion: captured.expected.stateVersion + 1,
              }
              this.#scheduleReceiveFlush(groupID, captured.entry)
            }
            let flushed = false
            try {
              await this.#flushDirtyAfterOpen(groupID, captured.entry)
              flushed = true
            } catch (recoveryError) {
              if (recoveryError instanceof GroupStateMismatchError) throw recoveryError
              if (error instanceof OpenCASConflictError) throw recoveryError
              if (this.#entries.get(groupID) === captured.entry)
                this.#scheduleReceiveFlush(groupID, captured.entry)
            }
            if (flushed && this.#entries.get(groupID) === captured.entry) this.invalidate(groupID)
            if (error instanceof OpenCASConflictError) continue
          }
          throw error
        }
        let published: boolean
        try {
          published = await this.#runLocked({
            groupID,
            entry: captured.entry,
            fn: async () => {
              if (
                this.#entries.get(groupID) === captured.entry &&
                captured.entry.mutations === captured.mutations
              ) {
                return this.#publishCommitted(groupID, {
                  handle: captured.clone,
                  version: {
                    epoch: captured.serialized.epoch,
                    stateVersion: captured.expected.stateVersion + 1,
                  },
                  senderHWM: captured.entry.senderLease?.hwm,
                })
              }
              return false
            },
          })
        } catch (error) {
          try {
            await this.#flushDirtyAfterOpen(groupID, captured.entry)
          } catch (recoveryError) {
            if (recoveryError instanceof GroupStateMismatchError) throw recoveryError
          } finally {
            if (this.#entries.get(groupID) === captured.entry) this.invalidate(groupID)
          }
          throw error
        }
        if (!published) {
          try {
            await this.#flushDirtyAfterOpen(groupID, captured.entry)
          } finally {
            if (this.#entries.get(groupID) === captured.entry) this.invalidate(groupID)
          }
        }
        return result
      }
      throw new GroupHandleConflictError(groupID)
    } finally {
      this.#openStaging.delete(groupID)
    }
  }

  #throwIfUncertainOpen(groupID: string): void {
    if (this.#entries.get(groupID)?.uncertainOpen != null)
      throw new GroupStateUncertainError(groupID)
  }

  async #resolveUncertainOpen(groupID: string, entry: Entry<TScope>): Promise<void> {
    const pending = entry.uncertainOpen
    if (pending == null || this.#entries.get(groupID) !== entry) return
    if (entry.uncertainOpenRead != null) return entry.uncertainOpenRead
    const read = (async () => {
      try {
        const store = await this.#scopes.store(this.#scopes.base)
        await store.get(groupID)
        if (this.#entries.get(groupID) !== entry || entry.uncertainOpen !== pending) return
        if (entry.receiverDirty > 0) await this.#flushDirtyAfterOpen(groupID, entry)
        entry.uncertainOpen = null
        entry.uncertainOpenDelay = RECEIVE_FLUSH_MS
        this.invalidate(groupID)
      } catch (error) {
        if (this.#entries.get(groupID) === entry && entry.uncertainOpen === pending) {
          entry.uncertainOpenDelay = Math.min(entry.uncertainOpenDelay * 2, 15_000)
          this.#scheduleReceiveFlush(groupID, entry)
        }
        this.#logger.warn('uncertain durable open status read failed', { groupID, error })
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
    if (this.#entries.get(groupID) !== entry || entry.receiverDirty === 0) return
    if (entry.receiverFlush != null) {
      try {
        await entry.receiverFlush
      } catch (error) {
        if (error instanceof GroupStateMismatchError) throw error
      }
    }
    let release: (() => void) | undefined
    for (;;) {
      const captured = await this.#runLocked({
        groupID,
        entry,
        fn: async () => {
          if (this.#entries.get(groupID) !== entry || entry.receiverDirty === 0) return null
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
        await captured.wait
        continue
      }
      try {
        const store = await this.#scopes.store(this.#scopes.base)
        for (let attempt = 0; attempt < 8; attempt++) {
          const row = await store.get(groupID)
          if (row == null || row.deleted || storedEpoch(row) !== captured.serialized.epoch) return
          const merged = this.#mergeReceiveState({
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
    }
  }

  withHandle<T>({ groupID, fn, scope }: WithHandleParams<T, TScope>): Promise<T> {
    return this.#durableMutation({
      groupID,
      scope: scope ?? this.#scopes.base,
      fn: async ({ handle: working, persist }) => ({
        result: await fn(working, persist),
        updated: working,
      }),
    })
  }

  withReceiveHandle<T>(
    groupID: string,
    fn: (handle: GroupHandle) => Promise<{ result: T; accepted: number }>,
  ): Promise<T> {
    return this.#withLockedHandle({
      groupID,
      fn: async (entry) => {
        entry.mutations++
        const handle = entry.handle as GroupHandle
        const before = handle.receiveGenerations()
        const unusedBefore = handle.receiveUnusedGenerations()
        const { result, accepted } = await fn(handle)
        if (this.#disposed) throw new GroupHandleRegistryDisposedError()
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
            void this.flushReceives(groupID).catch(() => {})
          } else {
            this.#scheduleReceiveFlush(groupID, entry)
          }
        }
        return { result, persist: false }
      },
    })
  }

  #scheduleReceiveFlush(groupID: string, entry: Entry<TScope>): void {
    if (entry.receiverTimer != null || this.#disposed) return
    entry.receiverTimer = this.#scheduleReceiveFlushTask(
      () => {
        entry.receiverTimer = null
        if (entry.uncertainOpen != null) return this.#resolveUncertainOpen(groupID, entry)
        return this.flushReceives(groupID).catch(() => {})
      },
      entry.uncertainOpen == null ? RECEIVE_FLUSH_MS : entry.uncertainOpenDelay,
    )
  }

  async flushReceives(groupID: string): Promise<void> {
    const entry = this.#entries.get(groupID)
    if (entry == null) return
    if (entry.receiverTimer != null) {
      entry.receiverTimer.cancel()
      entry.receiverTimer = null
    }
    if (entry.uncertainOpen != null) {
      this.#scheduleReceiveFlush(groupID, entry)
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
      this.#logger.error('persist: receiver MLS state failed', { groupID, error })
      throw error
    } finally {
      this.#receiverWrites.delete(drain)
      entry.receiverFlushing = 0
      entry.receiverFlush = null
      if (entry.receiverDirty > 0 && this.#entries.get(groupID) === entry) {
        this.#scheduleReceiveFlush(groupID, entry)
      }
    }
  }

  async #drainReceives(groupID: string, entry: Entry<TScope>): Promise<void> {
    while (entry.receiverDirty > 0 && this.#entries.get(groupID) === entry) {
      if (entry.writeGate != null) await entry.writeGate
      if (entry.intent != null) await entry.intent.settled
      if (this.#entries.get(groupID) !== entry) return
      if (entry.receiverTimer != null) {
        entry.receiverTimer.cancel()
        entry.receiverTimer = null
      }
      let included = 0
      let includedGenerations = new Map<number, number>()
      let includedSpentGenerations = new Map<number, Set<number>>()
      await this.#withLockedHandle({
        groupID,
        fn: async (current) => {
          if (current !== entry || this.#entries.get(groupID) !== entry || entry.intent != null)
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

  async dispose(): Promise<void> {
    this.#disposed = true
    for (const entry of this.#entries.values()) {
      entry.receiverTimer?.cancel()
      entry.receiverTimer = null
    }
    const checks = [...this.#entries]
      .filter(([, entry]) => entry.uncertainOpen != null)
      .map(([groupID, entry]) => {
        let finish: () => void = () => {}
        const done = new Promise<void>((resolve) => {
          finish = resolve
        })
        const task = this.#scheduleReceiveFlushTask(async () => {
          try {
            await this.#resolveUncertainOpen(groupID, entry)
          } finally {
            finish()
          }
        }, 0)
        return { task, done }
      })
    const drain = Promise.all([...this.#uncertainReads, ...checks.map((check) => check.done)])
      .then(() =>
        Promise.all([
          ...[...this.#entries.keys()]
            .filter((groupID) => this.#entries.get(groupID)?.uncertainOpen == null)
            .map((groupID) => this.flushReceives(groupID)),
          ...this.#receiverWrites,
        ]),
      )
      .catch((error: unknown) => {
        this.#logger.error('dispose: receive drain failed', { error })
      })
    let timeout: ReturnType<typeof setTimeout> | undefined
    await Promise.race([
      drain,
      new Promise<void>((resolve) => {
        timeout = setTimeout(resolve, DISPOSE_STATUS_TIMEOUT_MS)
      }),
    ])
    if (timeout != null) clearTimeout(timeout)
    for (const check of checks) check.task.cancel()
    for (const [groupID, entry] of this.#entries) {
      if (entry.receiverDirty === 0) continue
      this.#logger.error('dispose: unpersisted receive generations', {
        groupID,
        generationRange: [
          ...[...entry.receiverGenerationRanges].map(
            ([leaf, range]) => [leaf, `leaf ${leaf}: ${range.from}..${range.to}`] as const,
          ),
          ...[...entry.receiverSpentGenerations].flatMap(([leaf, generations]) =>
            [...generations].map((generation) => [leaf, `leaf ${leaf}: ${generation}`] as const),
          ),
        ]
          .sort(([a], [b]) => a - b)
          .map(([, description]) => description)
          .join(', '),
      })
    }
  }

  async withSenderHandle<T>(groupID: string, fn: (handle: GroupHandle) => Promise<T>): Promise<T> {
    let retries = 0
    for (let attempt = 0; ; attempt++) {
      try {
        return await this.#withLockedHandle({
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
            try {
              return { result: await fn(handle), persist: false }
            } finally {
              this.#senderFloors.set(groupID, {
                epoch,
                hwm: lease.hwm,
                generation: handle.senderGeneration(),
              })
            }
          },
        })
      } catch (error) {
        if (error instanceof SenderLeaseRequiredError) {
          const entry = this.#entries.get(groupID)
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
              this.#entries.get(groupID) === entry &&
              entry.intent == null &&
              entry.receiverDirty === 0 &&
              !this.#openStaging.has(groupID)
            ) {
              this.invalidate(groupID)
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
        this.invalidate(groupID)
      }
    }
  }

  async awaitRowOwner(groupID: string): Promise<void> {
    await this.#awaitRowOwner({
      groupID,
      entry: this.#entries.get(groupID),
      conflict: new GroupHandleConflictError(groupID),
    })
  }

  async #awaitRowOwner({ groupID, entry, conflict }: AwaitRowOwnerParams<TScope>): Promise<void> {
    const owners = [
      entry?.intent?.settled,
      this.#openStaging.has(groupID) ? this.#openTails.get(groupID) : undefined,
    ].filter((owner) => owner != null)
    if (owners.length === 0) return
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        Promise.all(owners),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(conflict), this.#mutexTimeoutMs)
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
    await this.flushReceives(groupID)
    this.#throwIfUncertainOpen(groupID)
    if (this.#entries.get(groupID) !== entry) return false
    const senderState = await this.#runLocked({
      groupID,
      entry,
      fn: async () => this.#senderStateSnapshot({ groupID, entry, epoch: reservation.epoch }),
    })
    const store = await this.#scopes.store(this.#scopes.base)
    this.#throwIfUncertainOpen(groupID)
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
        if (this.#entries.get(groupID) === entry) this.invalidate(groupID)
        return false
      }
      throw new Error(`Sender lease reservation changed without an advance for group ${groupID}`)
    }
    await this.readHandle({
      groupID,
      fn: (handle) => {
        if (Number(handle.epoch) !== reservation.epoch) return
        if (this.#entries.get(groupID) === entry)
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
      this.#entries.get(groupID) !== entry ||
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

  readHandle<T>({ groupID, fn, scope }: ReadHandleParams<T, TScope>): Promise<T> {
    const options = { scope }

    try {
      this.#throwIfUncertainOpen(groupID)
    } catch (error) {
      return Promise.reject(error)
    }
    const intent = this.#entries.get(groupID)?.intent
    if (intent != null && intent.scope === options?.scope) {
      if (intent.deleted) return Promise.reject(new MissingGroupMLSStateError(groupID))
      return Promise.resolve(intent.handle.clone()).then((handle) => {
        this.#throwIfUncertainOpen(groupID)
        return fn(handle)
      })
    }
    if (
      options?.scope != null &&
      options.scope !== this.#scopes.base &&
      this.#entries.get(groupID)?.handle == null
    ) {
      return this.#restoreShared({
        scope: options.scope,
        groupID,
        generation: this.#generation(groupID),
      }).then(({ handle }) => {
        this.#throwIfUncertainOpen(groupID)
        return fn(handle)
      })
    }
    return this.#withLockedHandle({
      groupID,
      scope: options?.scope,
      fn: async (entry) => ({
        result: (entry.handle as GroupHandle).clone(),
        persist: false,
      }),
    }).then((handle) => {
      this.#throwIfUncertainOpen(groupID)
      return fn(handle)
    })
  }

  async isPersistedEpoch(params: IsPersistedEpochParams<TScope>): Promise<boolean> {
    const store = await this.#scopes.store(params.scope)
    const row = await store.get(params.groupID)
    return row != null && !row.deleted && storedEpoch(row) === params.epoch
  }

  async readControlSnapshot(
    groupID: string,
    options?: { scope?: TScope },
  ): Promise<ControlSnapshot> {
    this.#throwIfUncertainOpen(groupID)
    const intent = this.#entries.get(groupID)?.intent
    if (intent != null && intent.scope === options?.scope) {
      if (intent.deleted) throw new MissingGroupMLSStateError(groupID)
      return this.#copyControlSnapshot(this.#makeControlSnapshot(intent.handle))
    }
    const published = this.#controlSnapshots.get(groupID)
    if (published != null) return this.#copyControlSnapshot(published.value)
    if (this.#committedAbsent.has(groupID) && options?.scope == null) {
      throw new MissingGroupMLSStateError(groupID)
    }
    const scope = options?.scope ?? this.#scopes.base
    if (scope !== this.#scopes.base) {
      const restored = await this.#restoreShared({
        scope,
        groupID,
        generation: this.#generation(groupID),
      })
      this.#throwIfUncertainOpen(groupID)
      return this.#copyControlSnapshot(this.#makeControlSnapshot(restored.handle))
    }
    const deadline = this.#runtime.monotonicNow() + this.#mutexTimeoutMs
    for (;;) {
      const generation = this.#generation(groupID)
      await this.#restoreShared({ scope, groupID, generation })
      this.#throwIfUncertainOpen(groupID)
      if (this.#generation(groupID) !== generation) {
        if (this.#runtime.monotonicNow() >= deadline) {
          throw new Error(`Group ${groupID} control snapshot was invalidated repeatedly`)
        }
        continue
      }
      const current = this.#controlSnapshots.get(groupID)
      if (current != null) return this.#copyControlSnapshot(current.value)
      if (this.#committedAbsent.has(groupID)) {
        throw new MissingGroupMLSStateError(groupID)
      }
      if (this.#runtime.monotonicNow() >= deadline) {
        throw new Error(`Group ${groupID} control snapshot was not published`)
      }
    }
  }

  #copyControlSnapshot(snapshot: ControlSnapshot): ControlSnapshot {
    return {
      get anchor() {
        return snapshot.anchor == null
          ? null
          : (JSON.parse(JSON.stringify(snapshot.anchor)) as GroupAnchor)
      },
      get roster() {
        return { roles: new Map(snapshot.roster.roles) }
      },
      get ledger() {
        return JSON.parse(JSON.stringify(snapshot.ledger)) as Array<LedgerLogEntry>
      },
      get bindings() {
        return new Map(
          Array.from(snapshot.bindings, ([did, binding]) => [did, structuredClone(binding)]),
        )
      },
      get revokedDIDs() {
        return new Set(snapshot.revokedDIDs)
      },
      get terminalRevokedDIDs() {
        return new Set(snapshot.terminalRevokedDIDs)
      },
      get memberLongForms() {
        return new Map(snapshot.memberLongForms)
      },
    }
  }

  #publishControlSnapshot(groupID: string, handle: GroupHandle): ControlSnapshot {
    const roster = handle.roster
    const ledger = handle.ledger
    const previous = this.#controlSnapshots.get(groupID)
    if (
      previous?.handle === handle &&
      previous.roster === roster &&
      previous.ledger === ledger &&
      previous.epoch === handle.epoch
    ) {
      return previous.value
    }
    const value = this.#makeControlSnapshot(handle)
    this.#controlSnapshots.set(groupID, {
      handle,
      roster,
      ledger,
      epoch: handle.epoch,
      value,
    })
    return value
  }

  #publishCommitted(
    groupID: string,
    state:
      | { handle: GroupHandle; version: GroupStateVersion; senderHWM?: number }
      | { handle: null; version: GroupStateVersion | null },
  ): boolean {
    const previous = this.#publishedVersions.get(groupID)
    const version = state.version
    if (
      previous != null &&
      (version == null ||
        version.epoch < previous.epoch ||
        (version.epoch === previous.epoch && version.stateVersion < previous.stateVersion))
    ) {
      return false
    }
    if (version != null) this.#publishedVersions.set(groupID, version)
    if (state.handle == null) {
      const entry = this.#entries.get(groupID)
      entry?.receiverTimer?.cancel()
      this.#entries.delete(groupID)
      this.#controlSnapshots.delete(groupID)
      this.#admissions.delete(groupID)
      this.#unavailableEpochs.delete(groupID)
      this.#senderFloors.delete(groupID)
      this.#committedAbsent.add(groupID)
      this.#generations.set(groupID, this.#generation(groupID) + 1)
      return true
    }
    if (version == null) return false
    const entry = this.#getOrCreateEntry(groupID)
    const replacing = entry.handle !== state.handle
    entry.handle = state.handle
    if (replacing) {
      entry.senderLease =
        state.senderHWM == null ? null : { epoch: version.epoch, hwm: state.senderHWM }
      entry.receiverDirty = 0
      entry.receiverGenerationRanges.clear()
      entry.receiverSpentGenerations.clear()
    }
    entry.durableEpoch = version.epoch
    entry.durableVersion = version.stateVersion
    this.#committedAbsent.delete(groupID)
    let members: ReadonlySet<string>
    try {
      members = new Set(this.#publishControlSnapshot(groupID, state.handle).memberLongForms.keys())
    } catch (error) {
      this.#publishEpoch({ groupID, handle: state.handle })
      throw error
    }
    this.#publishEpoch({ groupID, handle: state.handle, members })
    return true
  }

  #makeControlSnapshot(handle: GroupHandle): ControlSnapshot {
    const roster = handle.roster
    const ledger = handle.ledger
    const members = handle.listMembers()
    return {
      anchor: readGroupAnchor(handle),
      bindings: new Map(
        members.flatMap((member) => {
          const did = normalizeDID(member.id)
          const binding = handle.bindingOfDID(did)
          return binding == null ? [] : [[did, binding] as const]
        }),
      ),
      revokedDIDs: new Set(handle.revokedDevices().map(({ device }) => normalizeDID(device))),
      terminalRevokedDIDs: new Set(
        [...handle.registry.devices]
          .filter(
            ([, record]) =>
              record.status === 'revoked' &&
              (record.reason !== 'reset' || record.cascadedFrom != null),
          )
          .map(([device]) => normalizeDID(device)),
      ),
      roster: { roles: new Map(roster.roles) },
      ledger: ledger.slice(),
      memberLongForms: new Map(members.map((member) => [normalizeDID(member.id), member.longForm])),
    }
  }

  async withHandleReplacing<T>({
    groupID,
    fn,
    scope,
  }: WithHandleReplacingParams<T, TScope>): Promise<T> {
    return this.#durableMutation({
      groupID,
      scope: scope ?? this.#scopes.base,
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
    this.#throwIfUncertainOpen(groupID)
    return this.#scopes.withTransaction(scope, (tx) =>
      this.#durableMutation({ groupID, scope: tx, fn, options }),
    )
  }

  async #durableMutation<T>({
    groupID,
    scope,
    fn,
    options,
  }: DurableMutationParams<T, TScope>): Promise<T> {
    this.#throwIfUncertainOpen(groupID)
    const isBase = scope === this.#scopes.base
    if (isBase) {
      const dirty = this.#entries.get(groupID)
      if (dirty?.intent != null) throw new GroupHandleConflictError(groupID)
      if (dirty != null && (dirty.receiverDirty > 0 || dirty.receiverFlush != null)) {
        await this.flushReceives(groupID)
      }
    }
    const deadline = this.#runtime.monotonicNow() + this.#mutexTimeoutMs
    for (;;) {
      const entry = this.#getOrCreateEntry(groupID)
      this.#throwIfUncertainOpen(groupID)
      const generation = this.#generation(groupID)
      let restored: RestoredHandle | undefined
      if (entry.handle == null && entry.intent == null) {
        restored = await this.#restoreShared({ scope, groupID, generation })
      }
      let transactionRow: StoredGroupState | undefined
      if (this.#scopes.isTransactionBound(scope) && entry.intent == null) {
        const store = await this.#scopes.store(scope)
        transactionRow = await store.get(groupID)
        if (transactionRow == null) throw new MissingGroupMLSStateError(groupID)
      }
      const prepared = await this.#runLocked({
        groupID,
        entry,
        fn: async () => {
          this.#throwIfUncertainOpen(groupID)
          if (this.#entries.get(groupID) !== entry || this.#generation(groupID) !== generation) {
            return { retry: true as const }
          }
          if (entry.intent != null && entry.intent.scope !== scope) {
            throw new GroupHandleConflictError(groupID)
          }
          if (entry.intent?.deleted) throw new GroupHandleConflictError(groupID)
          if (isBase && entry.writeGate != null) {
            return { wait: entry.writeGate }
          }
          let source = entry.intent?.handle ?? entry.handle ?? restored?.handle
          if (source == null) return { retry: true as const }
          let expected = {
            epoch: entry.durableEpoch ?? Number(source.epoch),
            stateVersion: restored?.stateVersion ?? entry.durableVersion,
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
              serialized = this.#mergeReceiveState({
                groupID,
                durable: serialized,
                volatile: serializeGroupState(source).mlsState,
              })
            source = await restoreGroupState({
              serialized,
              crypto: this.#crypto,
              yield: !this.#scopes.isTransactionBound(scope),
            })
            await advanceRestoredSender(
              source,
              this.#restoredSenderTarget({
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
            this.#scopes.onCommit(scope, () => {
              if (entry.intent !== intent) return
              entry.intent = null
              if (intent.invalid) this.invalidate(groupID)
              else if (intent.written) {
                if (intent.deleted)
                  this.#publishCommitted(groupID, {
                    handle: null,
                    version: { epoch: intent.epoch, stateVersion: intent.version },
                  })
                else this.#installCommittedIntent({ groupID, entry, intent })
              }
              intent.finish()
            })
            this.#scopes.onRollback(scope, () => {
              if (entry.intent === intent) {
                entry.intent = null
                if (intent.invalid) this.invalidate(groupID)
              }
              intent.finish()
            })
          }
          const active = entry.intent
          return {
            working: source.clone({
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
        if (this.#runtime.monotonicNow() >= deadline) throw new GroupHandleConflictError(groupID)
        continue
      }
      let checkpointWritten = false
      try {
        const working = prepared.working
        this.#throwIfUncertainOpen(groupID)
        const before = {
          epoch: working.epoch,
          entries: new Set(working.ledger.map((entry) => entry.entryID)),
        }
        let expected = prepared.expected
        let receiverState = prepared.receiverState
        const persistCheckpoint = async (handle: GroupHandle): Promise<void> => {
          if (receiverState != null) {
            const version = await this.#persist({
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
          const serialized = serializeGroupState(handle)
          const version = await this.#persist({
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
        this.#throwIfUncertainOpen(groupID)
        if (!persist) return result
        if (receiverState != null) {
          const version = await this.#persist({
            scope,
            groupID,
            serialized: receiverState,
            stateVersion: expected.stateVersion + 1,
            expected,
          })
          expected = { epoch: expected.epoch, stateVersion: version }
        }
        const delta = this.#adoptionDelta(before, updated)
        const serialized = serializeGroupState(updated)
        const version = await this.#persist({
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
          const published = await this.#runLocked({
            groupID,
            entry,
            fn: async () => {
              if (this.#entries.get(groupID) !== entry) return false
              this.#publishCommitted(groupID, { handle: updated, version: written })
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
          this.#scopes.onCommit(scope, () => {
            const held = this.#entries.get(groupID)?.handle
            if (held !== updated) return
            this.#notifyAdopted(groupID, delta)
            updated.confirmAdopted()
          })
        return result
      } catch (error) {
        if (checkpointWritten || error instanceof GroupHandleConflictError) {
          if (isBase) {
            this.invalidate(groupID)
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
    const current = this.#entries.get(groupID)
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
    this.invalidate(groupID)
  }

  async #withLockedHandle<T>({
    groupID,
    scope,
    fn,
    keepOnPersistError = false,
  }: WithLockedHandleParams<T, TScope>): Promise<T> {
    this.#throwIfUncertainOpen(groupID)
    scope ??= this.#scopes.base
    const deadline = this.#runtime.monotonicNow() + this.#mutexTimeoutMs
    for (;;) {
      const entry = this.#getOrCreateEntry(groupID)
      this.#throwIfUncertainOpen(groupID)
      const generation = this.#generation(groupID)
      if (entry.handle == null) await this.#restoreShared({ scope, groupID, generation })
      const outcome = await this.#runLocked({
        groupID,
        entry,
        fn: async () => {
          this.#throwIfUncertainOpen(groupID)
          if (this.#generation(groupID) !== generation || this.#entries.get(groupID) !== entry) {
            return { retry: true as const }
          }
          if (scope === this.#scopes.base && entry.writeGate != null) {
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
        await outcome.wait
        continue
      }
      if ('retry' in outcome) {
        if (this.#runtime.monotonicNow() >= deadline) {
          throw new Error(`Group ${groupID} handle could not be held after repeated invalidation`)
        }
        continue
      }
      if (outcome.serialized != null) {
        const serialized = outcome.serialized
        try {
          this.#throwIfUncertainOpen(groupID)
          let version: number
          let merged: SerializedGroupState | undefined
          let senderHWM: number | undefined
          try {
            version = await this.#persist({
              scope,
              groupID,
              serialized,
              stateVersion: outcome.expected.stateVersion + 1,
              expected: outcome.expected,
            })
          } catch (error) {
            if (!keepOnPersistError || !(error instanceof GroupHandleConflictError)) throw error
            const store = await this.#scopes.store(scope)
            let savedVersion: number | undefined
            let attempts = 0
            for (; attempts < 8; attempts++) {
              const row = await store.get(groupID)
              if (row == null || row.deleted || storedEpoch(row) !== serialized.epoch) {
                if (this.#entries.get(groupID) === entry && !this.#openStaging.has(groupID)) {
                  this.invalidate(groupID)
                }
                throw error
              }
              merged = this.#mergeReceiveState({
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
            this.#logger.info('persist: merged superseded receiver MLS state', {
              groupID,
              attempts: attempts + 1,
            })
            version = savedVersion
          }
          const written = { epoch: serialized.epoch, stateVersion: version }
          if (merged == null) {
            if (this.#entries.get(groupID) !== entry) {
              this.#dropSupersededEntry(groupID, written)
            } else if (entry.handle === outcome.snapshot) {
              this.#publishCommitted(groupID, { handle: outcome.snapshot, version: written })
            }
          } else {
            await this.#runLocked({
              groupID,
              entry,
              fn: async () => {
                if (this.#entries.get(groupID) !== entry) {
                  this.#dropSupersededEntry(groupID, written)
                  return
                }
                const current = entry.handle
                if (current == null) return
                if (entry.durableEpoch !== serialized.epoch || entry.durableVersion > version)
                  return
                const live = this.#mergeReceiveState({
                  groupID,
                  durable: merged,
                  volatile: serializeGroupState(current).mlsState,
                })
                const handle = await restoreGroupState({
                  serialized: live,
                  yield: !this.#scopes.isTransactionBound(scope),
                  crypto: this.#crypto,
                })
                await advanceRestoredSender(
                  handle,
                  this.#restoredSenderTarget({ groupID, epoch: live.epoch, hwm: senderHWM ?? 0 }),
                )
                entry.handle = handle
                entry.senderLease = senderHWM == null ? null : { epoch: live.epoch, hwm: senderHWM }
                this.#publishCommitted(groupID, { handle, version: written })
              },
            })
          }
        } catch (error) {
          if (!keepOnPersistError && !(error instanceof GroupStateUncertainError))
            this.invalidate(groupID)
          throw error
        }
      }
      return outcome.result
    }
  }

  #runLocked<T>({ groupID, entry, fn }: RunLockedParams<T, TScope>): Promise<T> {
    const controller = new AbortController()
    let lockError: Error | undefined
    let timer: { cancel(): void } | undefined
    const result = entry.mutex.run(
      () => {
        timer?.cancel()
        timer = undefined
        return fn()
      },
      { signal: controller.signal },
    )
    timer = this.#scheduleMutexTimeout(() => {
      lockError = new Error(
        `Group ${groupID} handle is locked: no operation released it within ${this.#mutexTimeoutMs}ms`,
      )
      controller.abort(lockError)
    }, this.#mutexTimeoutMs)
    result.then(
      () => timer?.cancel(),
      (error: unknown) => {
        timer?.cancel()
        if (lockError != null && error === lockError) {
          this.#logger.error('group handle lock not acquired', {
            groupID,
            timeoutMs: this.#mutexTimeoutMs,
          })
        }
      },
    )
    return result
  }

  groupEpoch(groupID: string): number | null {
    return this.#epochs.get(groupID) ?? null
  }

  handleLineage(groupID: string): number {
    return this.#lineages.get(groupID) ?? 0
  }

  onHandleDisplaced(listener: (groupID: string) => void): () => void {
    this.#displacedListeners.add(listener)
    return () => {
      this.#displacedListeners.delete(listener)
    }
  }

  #notifyDisplaced(groupID: string): void {
    for (const listener of this.#displacedListeners) {
      try {
        listener(groupID)
      } catch (error) {
        this.#logger.warn('handle-displaced listener threw', { groupID, error })
      }
    }
  }

  groupAdmission(groupID: string): SendAdmission {
    const admission = this.#admissions.get(groupID)
    if (admission == null) throw new NoPublishedAdmissionError(groupID)
    return { ...admission }
  }

  onEpochChanged(
    listener: (groupID: string, epoch: number, members?: ReadonlySet<string>) => void,
  ): () => void {
    this.#epochListeners.add(listener)
    return () => {
      this.#epochListeners.delete(listener)
    }
  }

  onDecryptFailure(listener: (failure: DecryptFailure) => void): () => void {
    this.#decryptFailureListeners.add(listener)
    return () => {
      this.#decryptFailureListeners.delete(listener)
    }
  }

  reportDecryptFailure(failure: DecryptFailure): void {
    for (const listener of this.#decryptFailureListeners) {
      try {
        listener(failure)
      } catch (error) {
        this.#logger.warn('decrypt-failure listener threw', { groupID: failure.groupID, error })
      }
    }
  }

  onStateMismatch(listener: (mismatch: StateMismatch) => void): () => void {
    this.#stateMismatchListeners.add(listener)
    return () => {
      this.#stateMismatchListeners.delete(listener)
    }
  }

  reportStateMismatch(mismatch: StateMismatch): void {
    for (const listener of this.#stateMismatchListeners) {
      try {
        listener(mismatch)
      } catch (error) {
        this.#logger.warn('state-mismatch listener threw', { groupID: mismatch.groupID, error })
      }
    }
  }

  #mergeReceiveState({
    groupID,
    durable,
    volatile,
  }: MergeReceiveStateParams): SerializedGroupState {
    try {
      return mergeReceiveState(durable, volatile)
    } catch (error) {
      if (error instanceof GroupStateMismatchError) {
        const entry = this.#entries.get(groupID)
        if (entry != null) entry.uncertainOpen = null
        this.invalidate(groupID)
        this.reportStateMismatch({ groupID, field: error.field })
      }
      throw error
    }
  }

  #publishEpoch({ groupID, handle, members }: PublishEpochParams): void {
    const epoch = Number(handle.epoch)
    const previous = this.#epochs.get(groupID)
    const recovering = this.#unavailableEpochs.has(groupID)
    this.#admissions.set(groupID, handle.sendAdmission())
    this.#epochs.set(groupID, epoch)
    if (members === undefined) this.#unavailableEpochs.add(groupID)
    else this.#unavailableEpochs.delete(groupID)
    if (
      previous === undefined ||
      (previous === epoch && (members === undefined ? recovering : !recovering))
    ) {
      return
    }
    for (const listener of this.#epochListeners) {
      try {
        listener(groupID, epoch, members)
      } catch (error) {
        this.#logger.warn('epoch-change listener threw', { groupID, epoch, error })
      }
    }
  }

  invalidate(groupID: string): void {
    const entry = this.#entries.get(groupID)
    if (entry?.uncertainOpen != null) {
      this.#controlSnapshots.delete(groupID)
      this.#committedAbsent.delete(groupID)
      return
    }
    entry?.receiverTimer?.cancel()
    this.#entries.delete(groupID)
    this.#controlSnapshots.delete(groupID)
    this.#committedAbsent.delete(groupID)
    this.#generations.set(groupID, this.#generation(groupID) + 1)
  }

  #restoredSenderTarget({ groupID, epoch, hwm }: RestoredSenderTargetParams): number {
    const floor = this.#senderFloors.get(groupID)
    return floor?.epoch === epoch && floor.hwm === hwm ? floor.generation : hwm
  }

  #generation(groupID: string): number {
    return this.#generations.get(groupID) ?? 0
  }

  #restoreShared({
    scope,
    groupID,
    generation,
  }: RestoreSharedParams<TScope>): Promise<RestoredHandle> {
    if (scope === this.#scopes.base && this.#committedAbsent.has(groupID)) {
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

    const scope = options?.scope ?? this.#scopes.base
    if (options?.precondition != null && !this.#scopes.isTransactionBound(scope)) {
      return this.#scopes.withTransaction(scope, (tx) =>
        this.replaceHandle({ groupID, handle, ...options, scope: tx }),
      )
    }
    return this.#durableMutation({
      groupID,
      scope,
      fn: async ({ handle: held, scope: tx }) => {
        await options?.guard?.(held)
        if (precondition != null && !(await precondition(tx, handle)))
          return { result: false, updated: held, persist: false }
        if (
          handle.epoch < held.epoch ||
          (options?.requireNewerEpoch === true && handle.epoch === held.epoch)
        ) {
          this.#logger.warn('replaceHandle: refused a handle behind the one held', {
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
    if (!this.#scopes.isTransactionBound(scope))
      return this.#scopes.withTransaction(scope, (tx) =>
        this.deleteHandle({ groupID, scope: tx, expected, authoritativeHandle }),
      )
    this.#throwIfUncertainOpen(groupID)
    const p2pStore = await this.#scopes.store(scope)
    const { row, restored } = await this.#loadRow({
      scope,
      groupID,
      generation: this.#generation(groupID),
    })
    this.#throwIfUncertainOpen(groupID)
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
    const handle = authoritativeHandle ?? (restored as RestoredHandle).handle
    await this.#hooks?.beforeDelete?.(scope, { groupID, handle })
    if (scope === this.#scopes.base) {
      const removed = await p2pStore.delete({
        groupID,
        expected: {
          epoch: storedEpoch(row),
          stateVersion: row.stateVersion,
        },
      })
      if (!removed) throw new GroupHandleConflictError(groupID)
      this.#publishCommitted(groupID, {
        handle: null,
        version: { epoch: storedEpoch(row), stateVersion: row.stateVersion + 1 },
      })
      return
    }
    const entry = this.#getOrCreateEntry(groupID)
    const intent = await this.#runLocked({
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
          handle: entry.handle as GroupHandle,
          epoch: storedEpoch(row),
          version: row.stateVersion,
          deleted: false,
          written: false,
          invalid: false,
          finish,
          settled,
        }
        entry.intent = created
        this.#scopes.onCommit(scope, () => {
          if (entry.intent === created) {
            entry.intent = null
            if (created.written && created.deleted) {
              this.#publishCommitted(groupID, {
                handle: null,
                version: { epoch: created.epoch, stateVersion: created.version },
              })
            }
          }
          created.finish()
        })
        this.#scopes.onRollback(scope, () => {
          if (entry.intent === created) entry.intent = null
          created.finish()
        })
        return created
      },
    })
    this.#throwIfUncertainOpen(groupID)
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
    this.#throwIfUncertainOpen(groupID)
    const serialized = serializeGroupState(handle)
    const { row, restored } = await this.#loadRow({
      scope,
      groupID,
      generation: this.#generation(groupID),
    })
    this.#throwIfUncertainOpen(groupID)
    if (row != null && !row.deleted && replace !== true) {
      throw new Error(`GroupHandleRegistry.seed: handle already stored for group ${groupID}`)
    }
    if (row != null && !row.deleted && storedEpoch(row) >= serialized.epoch) {
      throw new GroupHandleConflictError(groupID)
    }
    if (row != null && storedEpoch(row) >= serialized.epoch)
      throw new GroupHandleConflictError(groupID)
    const displacing = row != null && !row.deleted
    const displace = (): void => {
      this.#lineages.set(groupID, this.handleLineage(groupID) + 1)
    }
    const nextVersion = row == null ? 0 : row.stateVersion + 1
    const entry = this.#getOrCreateEntry(groupID)
    let intent: TransactionIntent<TScope> | null = null
    if (scope !== this.#scopes.base) {
      await this.#runLocked({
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
            handle,
            epoch: serialized.epoch,
            version: nextVersion,
            deleted: false,
            written: false,
            invalid: false,
            finish,
            settled,
          }
          entry.intent = intent
          this.#scopes.onCommit(scope, () => {
            if (entry.intent !== intent) return
            entry.intent = null
            let displaced = false
            if (intent?.invalid) this.invalidate(groupID)
            else if (intent?.written && !intent.deleted) {
              if (displacing) {
                displace()
                displaced = true
              }
              this.#installCommittedIntent({ groupID, entry, intent })
            }
            intent?.finish()
            if (displaced) this.#notifyDisplaced(groupID)
          })
          this.#scopes.onRollback(scope, () => {
            if (entry.intent === intent) entry.intent = null
            intent?.finish()
          })
        },
      })
    }
    await this.#scopes.withTransaction(scope, async (tx) => {
      const store = await this.#scopes.store(tx)
      this.#throwIfUncertainOpen(groupID)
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
      this.#scopes.onCommit(scope, () => {
        if (displacing) displace()
        this.#publishCommitted(groupID, {
          handle,
          version: { epoch: serialized.epoch, stateVersion: nextVersion },
        })
        if (displacing) this.#notifyDisplaced(groupID)
      })
    this.#scopes.onCommit(scope, () => handle.confirmAdopted())
  }

  #getOrCreateEntry(groupID: string): Entry<TScope> {
    let entry = this.#entries.get(groupID)
    if (entry == null) {
      entry = {
        handle: null,
        mutex: createMutex(),
        senderLease: null,
        senderRenewal: null,
        writeGate: null,
        intent: null,
        durableEpoch: null,
        durableVersion: 0,
        receiverDirty: 0,
        receiverGenerationRanges: new Map(),
        receiverSpentGenerations: new Map(),
        receiverFlushing: 0,
        receiverTimer: null,
        receiverFlush: null,
        uncertainOpen: null,
        uncertainOpenRead: null,
        uncertainOpenDelay: RECEIVE_FLUSH_MS,
        mutations: 0,
      }
      this.#entries.set(groupID, entry)
    }
    return entry
  }

  #installCommittedIntent({ groupID, entry, intent }: InstallCommittedIntentParams<TScope>): void {
    if (this.#entries.get(groupID) !== entry) return
    if (
      this.#publishCommitted(groupID, {
        handle: intent.handle,
        version: { epoch: intent.epoch, stateVersion: intent.version },
      })
    ) {
      this.#generations.set(groupID, this.#generation(groupID) + 1)
      this.#notifyAdopted(groupID, intent.adoption)
      intent.handle.confirmAdopted()
    }
  }

  async #loadRequired({
    scope,
    groupID,
    generation,
  }: LoadRequiredParams<TScope>): Promise<RestoredHandle> {
    const { restored } = await this.#loadRow({ scope, groupID, generation })
    if (restored == null) throw new MissingGroupMLSStateError(groupID)
    return restored
  }

  async #loadRow({
    scope,
    groupID,
    generation,
    yield: yieldRestore,
  }: LoadRowParams<TScope>): Promise<{
    row: StoredGroupState | undefined
    restored: RestoredHandle | null
  }> {
    const observedVersion = this.#publishedVersions.get(groupID)
    const p2pStore = await this.#scopes.store(scope)
    const row = await p2pStore.get(groupID, { includeDeleted: true })
    if (row == null || row.deleted) {
      this.#logger.debug('restore: no MLS state', { groupID })
      const entry = this.#getOrCreateEntry(groupID)
      await this.#runLocked({
        groupID,
        entry,
        fn: async () => {
          if (
            this.#entries.get(groupID) === entry &&
            this.#generation(groupID) === generation &&
            entry.intent == null &&
            this.#publishedVersions.get(groupID) === observedVersion
          ) {
            this.#publishCommitted(groupID, {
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
    if (
      scope !== this.#scopes.base &&
      this.#entries.get(groupID)?.handle == null &&
      this.#entries.get(groupID)?.intent == null
    ) {
      await this.#loadRow({ scope: this.#scopes.base, groupID, generation, yield: false })
      generation = this.#generation(groupID)
    }
    const entry = this.#getOrCreateEntry(groupID)
    const cachedHandle = await this.#runLocked({
      groupID,
      entry,
      fn: async () => {
        if (
          this.#entries.get(groupID) !== entry ||
          this.#generation(groupID) !== generation ||
          entry.intent != null ||
          entry.handle == null ||
          entry.durableEpoch !== storedEpoch(row) ||
          entry.durableVersion !== row.stateVersion ||
          entry.receiverDirty > 0 ||
          entry.receiverFlush != null
        )
          return null
        return entry.handle.clone()
      },
    })
    const senderHWM = row.senderGenerationHWM ?? 0
    const senderTarget = this.#restoredSenderTarget({
      groupID,
      epoch: storedEpoch(row),
      hwm: senderHWM,
    })
    if (cachedHandle != null) {
      await advanceRestoredSender(cachedHandle, senderTarget)
      return {
        row,
        restored: { handle: cachedHandle, stateVersion: row.stateVersion, senderHWM },
      }
    }
    this.#logger.debug('restore: MLS state', {
      groupID,
      epoch: storedEpoch(row),
    })
    const handle = await restoreGroupState({
      serialized: row.serialized,
      yield: yieldRestore ?? !this.#scopes.isTransactionBound(scope),
      crypto: this.#crypto,
    })
    await advanceRestoredSender(handle, senderTarget)
    const restored = { handle, stateVersion: row.stateVersion ?? 0, senderHWM }
    await this.#runLocked({
      groupID,
      entry,
      fn: async () => {
        const publish = () => {
          if (
            this.#entries.get(groupID) !== entry ||
            this.#generation(groupID) !== generation ||
            entry.intent != null
          )
            return
          this.#publishCommitted(groupID, {
            handle:
              entry.durableEpoch === storedEpoch(row) &&
              entry.durableVersion === restored.stateVersion
                ? (entry.handle ?? handle)
                : handle,
            version: { epoch: storedEpoch(row), stateVersion: restored.stateVersion },
            senderHWM,
          })
        }
        if (scope === this.#scopes.base) publish()
        else {
          const published = this.#publishedVersions.get(groupID)
          if (
            published != null &&
            (published.epoch > storedEpoch(row) ||
              (published.epoch === storedEpoch(row) &&
                published.stateVersion > restored.stateVersion))
          )
            return
          this.#scopes.onCommit(scope, publish)
        }
      },
    })
    return { row, restored }
  }

  async settled(groupID: string): Promise<void> {
    const entry = this.#entries.get(groupID)
    if (entry?.writeGate != null) await entry.writeGate
    if (entry?.intent != null) await entry.intent.settled
  }

  async refresh(groupID: string): Promise<void> {
    await this.#loadRow({
      scope: this.#scopes.base,
      groupID,
      generation: this.#generation(groupID),
    })
  }

  async #persist({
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
      this.#throwIfUncertainOpen(groupID)
      const store = await this.#scopes.store(tx)
      await this.#hooks?.beforeSave?.(tx, info)
      const saved = await store.save({ groupID, serialized, stateVersion, expected })
      if (!saved) throw new GroupHandleConflictError(groupID)
      await this.#hooks?.afterSave?.(tx, info)
      this.#logger.debug('persist: MLS state', { groupID, epoch: serialized.epoch })
      return stateVersion
    }
    return this.#hooks?.saveNeedsTransaction?.(scope, info) === true
      ? this.#scopes.withTransaction(scope, persist)
      : persist(scope)
  }
}

function storedEpoch(state: StoredGroupState): number {
  return state.deleted ? state.epoch : state.serialized.epoch
}
