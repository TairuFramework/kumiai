import type { CryptoProvider } from '@kokuin/crypto'
import {
  type GroupAnchor,
  type GroupHandle,
  type GroupHandleEncryptParams,
  type GroupHandleEvents,
  type GroupStateMismatchError,
  type HubValue,
  type LeafBinding,
  type LeafChanges,
  type LedgerEntryResolver,
  type LedgerEntrySink,
  type LedgerLogEntry,
  MLSErrors,
  type ResolveControllerChain,
  type RosterState,
  type SerializedGroupState,
  type TokenSet,
} from '@kumiai/mls'
import type { PendingAppFrame } from '@kumiai/rpc'
import type { Mutex } from '@sozai/async'
import { CodedError } from '@sozai/error'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { DecryptFailure } from './encryptor.js'
import { GroupStateErrors } from './error-registry.js'
import type {
  GroupStateHooks,
  GroupStatePrecondition,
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

export type ReceiveHandle = Omit<
  GroupHandle,
  'encrypt' | 'restrictEncryption' | 'advanceSenderGeneration' | 'clone'
>

export type ReceiveOutcome<T> = { result: T; accepted: number }

export type ReceiveFn<T> = (
  handle: ReceiveHandle,
) => Promise<ReceiveOutcome<T> | { finish: () => ReceiveOutcome<T> }>

export type ReadHandleParams<T, TScope> = {
  groupID: string
  fn: (handle: GroupHandle) => Promise<T> | T
  scope?: TScope
}

export type WithHandleReplacingParams<T, TScope> = {
  options?: HandleCallOptions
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

export type HoldGroupWritesParams<T> = { groupID: string; fn: () => Promise<T> }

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

export type DurableMutation<TScope> = InTransactionMutation<TScope> & {
  persist: (handle: GroupHandle) => Promise<void>
}

export type AwaitRowOwnerParams<TScope> = {
  groupID: string
  entry: Entry<TScope> | undefined
  conflict: GroupHandleConflictError
}

export type RenewSenderLeaseParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  reservation: SenderLeaseReservation
}

export type SenderStateSnapshotParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  epoch: number
}

export type DurableMutationParams<T, TScope> = {
  groupID: string
  scope: TScope
  fn: (
    mutation: DurableMutation<TScope>,
  ) => Promise<{ result: T; updated: GroupHandle; persist?: boolean }>
  options?: HandleCallOptions
}

export type WithLockedHandleParams<T, TScope> = {
  groupID: string
  scope?: TScope
  fn: (entry: Entry<TScope>, scope: TScope) => Promise<{ result: T; persist: boolean }>
  keepOnPersistError?: boolean
}

export type RunLockedParams<T, TScope> = {
  groupID: string
  entry: Entry<TScope>
  fn: () => Promise<T>
}

export type MergeReceiveStateParams = {
  groupID: string
  durable: SerializedGroupState
  volatile: Uint8Array
}

export type EpochChangeListenerParams = {
  groupID: string
  epoch: number
  members: ReadonlySet<string> | undefined
  changes: LeafChanges | null
}

export type EpochChangeListener = (params: EpochChangeListenerParams) => void

export type PublishEpochParams = {
  groupID: string
  handle: GroupHandle
  members?: ReadonlySet<string>
}

export type SenderEpochParams = { groupID: string; epoch: number }

export type ObservedSenderMarkParams = SenderEpochParams & { hwm: number }

export type TakeGenerationParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  handle: GroupHandle
}

export type EncryptMessageParams = Omit<GroupHandleEncryptParams, 'permit'> & { groupID: string }

export type RestoreSharedParams<TScope> = { scope: TScope; groupID: string; generation: number }

export type InstallCommittedIntentParams<TScope> = {
  groupID: string
  entry: Entry<TScope>
  intent: TransactionIntent<TScope>
}

export type LoadRequiredParams<TScope> = { scope: TScope; groupID: string; generation: number }

export type LoadRowParams<TScope> = { scope: TScope; groupID: string; generation: number }

export type PersistParams<TScope> = {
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

export class MissingGroupMLSStateError extends CodedError {
  constructor(groupID: string, options?: ErrorOptions) {
    super(
      GroupStateErrors.params('GROUP_MLS_STATE_MISSING', {
        ...options,
        message: `No MLS state for group ${groupID}`,
      }),
    )
    this.name = 'MissingGroupMLSStateError'
  }
}

export type HandleCallOptions = {
  entrySlot?: LedgerEntrySlot
  resolveLedgerEntries?: LedgerEntryResolver
  onLedgerEntries?: LedgerEntrySink
}

export type GroupHandleRegistryParams<TScope> = {
  resolveControllerChain?: ResolveControllerChain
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

export const MUTEX_ACQUIRE_TIMEOUT_MS = 15_000

export const SENDER_LEASE_SIZE = 64

export const SENDER_LEASE_RENEW_BELOW = 16

export const SENDER_LEASE_RETRIES = 3

export const RECEIVE_FLUSH_MS = 250

export const RECEIVE_FLUSH_FRAMES = 64

export const DISPOSE_STATUS_TIMEOUT_MS = 500

export class SenderLeaseSupersededError extends Error {}

export type SenderLeaseReservation = { epoch: number; current: number; expectedHWM: number }

export class SenderLeaseRequiredError extends Error {
  #reservation: SenderLeaseReservation

  constructor(reservation: SenderLeaseReservation) {
    super('Sender lease renewal required')
    this.#reservation = reservation
  }

  get reservation(): SenderLeaseReservation {
    return this.#reservation
  }
}

export const SENDER_PERMIT = Symbol('GroupHandleRegistry sender')

export function restrictSender(handle: GroupHandle): void {
  handle.restrictEncryption(SENDER_PERMIT)
}

export async function prepareRestoredHandle(handle: GroupHandle, target: number): Promise<void> {
  restrictSender(handle)
  if (!handle.canAdvanceSender) return
  try {
    await handle.advanceSenderGeneration({ target })
  } catch (error) {
    if (!MLSErrors.isDirect(error, 'LEAF_LAPSED')) throw error
  }
}

export type SeedParams<TScope> = {
  groupID: string
  handle: GroupHandle
  scope: TScope
  replace?: boolean
}

export type MutexTimeoutScheduler = (callback: () => void, delayMs: number) => { cancel(): void }

export function scheduleTimer(callback: () => void, delayMs: number): { cancel(): void } {
  const timer = setTimeout(callback, delayMs)
  return { cancel: () => clearTimeout(timer) }
}

export type Entry<TScope> = {
  handle: GroupHandle | null
  mutex: Mutex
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
  uncertainOpen: { epoch: number; stateVersion: number; failure?: { error: unknown } } | null
  uncertainOpenRead: Promise<void> | null
  uncertainOpenDelay: number
  mutations: number
  active: boolean
  retirement: Promise<void> | null
}

export type AdoptionEvents = {
  revoked: GroupHandleEvents['deviceRevoked']
  beacons: Array<GroupHandleEvents['controllerBeaconChanged']>
}

export type TransactionIntent<TScope> = {
  adoption: AdoptionEvents
  scope: TScope
  handle: GroupHandle | null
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

export class GroupHandleLockedError extends Error {}

export class GroupHandleConflictError extends CodedError {
  constructor(groupID: string, options?: ErrorOptions) {
    super(
      GroupStateErrors.params('GROUP_HANDLE_CONFLICT', {
        ...options,
        message: `MLS state persist was superseded for group ${groupID}; retry the operation`,
      }),
    )
    this.name = 'GroupHandleConflictError'
  }
}

export class GroupStateUncertainError extends CodedError {
  constructor(groupID: string, options?: ErrorOptions) {
    super(
      GroupStateErrors.params('GROUP_STATE_UNCERTAIN', {
        ...options,
        message: `MLS state for group ${groupID} is uncertain; retry the operation`,
      }),
    )
    this.name = 'GroupStateUncertainError'
  }
}

export function createStaleStateError(groupID: string, options?: ErrorOptions): CodedError {
  return GroupStateErrors.create('GROUP_STATE_STALE', {
    ...options,
    message: `Cached MLS state for group ${groupID} is not the stored state; reload the group`,
  })
}

export class NoPublishedAdmissionError extends Error {
  constructor(groupID: string) {
    super(`No published MLS admission for group ${groupID}`)
    this.name = 'NoPublishedAdmissionError'
  }
}

export class OpenCASConflictError extends Error {}

export type ControlSnapshot = {
  capabilityTokens: TokenSet
  anchor: GroupAnchor | null
  roster: RosterState
  hub: HubValue | null
  ledger: ReadonlyArray<LedgerLogEntry>
  bindings: ReadonlyMap<string, LeafBinding>
  revokedDIDs: ReadonlySet<string>
  terminalRevokedDIDs: ReadonlySet<string>
  memberLongForms: ReadonlyMap<string, string>
}

export type PublishedControlSnapshot = {
  handle: GroupHandle
  roster: RosterState
  ledger: ReadonlyArray<LedgerLogEntry>
  epoch: bigint
  value: ControlSnapshot
}

export type RestoredHandle = { handle: GroupHandle; stateVersion: number; senderHWM: number }

export type SenderRecord = { epoch: number; next: number; limit: number; mark: number }

export type RegistryHandleEvents = {
  [Event in keyof GroupHandleEvents]: { groupID: string; data: GroupHandleEvents[Event] }
}

export function storedEpoch(state: StoredGroupState): number {
  return state.deleted ? state.epoch : state.serialized.epoch
}
