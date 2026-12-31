import { type GroupHandle, restoreGroupState, type SendAdmission } from '@kumiai/mls'
import { getLogger } from '@sozai/log'

import type { DecryptFailure } from './encryptor.js'
import { RegistryCore } from './registry-core.js'
import { RegistryDurableOpen } from './registry-durable-open.js'
import { RegistryLifecycle } from './registry-lifecycle.js'
import { RegistryMutations } from './registry-mutations.js'
import { RegistryReceive } from './registry-receive.js'
import { type GroupReload, RegistryReload } from './registry-reload.js'
import { RegistrySenderLease } from './registry-sender-lease.js'
import { RegistrySnapshots } from './registry-snapshots.js'
import {
  type ControlSnapshot,
  type DeleteHandleParams,
  DISPOSE_STATUS_TIMEOUT_MS,
  type EncryptMessageParams,
  type EpochChangeListener,
  type GroupHandleRegistryParams,
  type HoldGroupWritesParams,
  type IsPersistedEpochParams,
  MissingGroupMLSStateError,
  MUTEX_ACQUIRE_TIMEOUT_MS,
  type OpenStagedFn,
  type ReadHandleParams,
  type ReceiveFn,
  type RegistryHandleEvents,
  type ReplaceHandleParams,
  restrictSender,
  type SeedParams,
  type StateMismatch,
  scheduleTimer,
  storedEpoch,
  type WithHandleParams,
  type WithHandleReplacingInTransactionParams,
  type WithHandleReplacingParams,
} from './registry-types.js'

export type { GroupReload } from './registry-reload.js'
export {
  type ControlSnapshot,
  type DeleteHandleParams,
  type EncryptMessageParams,
  type EpochChangeListener,
  type EpochChangeListenerParams,
  GroupHandleConflictError,
  GroupHandleRegistryDisposedError,
  type GroupHandleRegistryParams,
  GroupStateUncertainError,
  type HandleCallOptions,
  type HoldGroupWritesParams,
  type InTransactionMutation,
  type IsPersistedEpochParams,
  MissingGroupMLSStateError,
  type MutexTimeoutScheduler,
  NoPublishedAdmissionError,
  type OpenStagedFn,
  type ReadHandleParams,
  type ReceiveFlushScheduler,
  type ReceiveFn,
  type ReceiveHandle,
  type ReceiveOutcome,
  type RegistryHandleEvents,
  type ReplaceHandleParams,
  type ScheduledTask,
  type SeedParams,
  type StateMismatch,
  type WithHandleParams,
  type WithHandleReplacingInTransactionParams,
  type WithHandleReplacingParams,
} from './registry-types.js'

export class GroupHandleRegistry<TScope> {
  #snapshots: RegistrySnapshots<TScope>
  #durableOpen: RegistryDurableOpen<TScope>
  #receive: RegistryReceive<TScope>
  #senderLease: RegistrySenderLease<TScope>
  #mutations: RegistryMutations<TScope>
  #lifecycle: RegistryLifecycle<TScope>
  #core: RegistryCore<TScope>
  #reload: RegistryReload<TScope>

  constructor(params: GroupHandleRegistryParams<TScope>) {
    const hooks = params.hooks
    const runtime = params.runtime
    const crypto = params.crypto
    const onAppOpenFailure = params.onAppOpenFailure
    const scopes = params.scopes
    const logger = params.logger ?? getLogger(['kumiai', 'mls-rpc', 'group-handle-registry'])
    const mutexTimeoutMs = params.mutexTimeoutMs ?? MUTEX_ACQUIRE_TIMEOUT_MS
    const scheduleMutexTimeout = params.scheduleMutexTimeout ?? scheduleTimer
    const scheduleReceiveFlush = params.scheduleReceiveFlush
    const facade = this
    this.#core = new RegistryCore({
      resolveControllerChain: params.resolveControllerChain,
      runtime,
      crypto,
      scopes,
      logger,
      mutexTimeoutMs,
      scheduleMutexTimeout,
    })
    this.#snapshots = new RegistrySnapshots({
      get durableOpen() {
        return facade.#durableOpen
      },
      core: this.#core,
      get lifecycle() {
        return facade.#lifecycle
      },
      get senderLease() {
        return facade.#senderLease
      },
    })
    this.#durableOpen = new RegistryDurableOpen({
      facade: this,
      get mutations() {
        return facade.#mutations
      },
      core: this.#core,
      get receive() {
        return facade.#receive
      },
      snapshots: this.#snapshots,
      onAppOpenFailure,
    })
    this.#receive = new RegistryReceive({
      facade: this,
      get mutations() {
        return facade.#mutations
      },
      core: this.#core,
      durableOpen: this.#durableOpen,
      scheduleReceiveFlush,
    })
    this.#senderLease = new RegistrySenderLease({
      get mutations() {
        return facade.#mutations
      },
      core: this.#core,
      durableOpen: this.#durableOpen,
      facade: this,
    })
    this.#mutations = new RegistryMutations({
      facade: this,
      core: this.#core,
      durableOpen: this.#durableOpen,
      receive: this.#receive,
      get lifecycle() {
        return facade.#lifecycle
      },
      senderLease: this.#senderLease,
      snapshots: this.#snapshots,
    })
    this.#lifecycle = new RegistryLifecycle({
      facade: this,
      core: this.#core,
      snapshots: this.#snapshots,
      mutations: this.#mutations,
      durableOpen: this.#durableOpen,
      senderLease: this.#senderLease,
      hooks,
    })
    this.#reload = new RegistryReload({
      facade: this,
      core: this.#core,
      durableOpen: this.#durableOpen,
      mutations: this.#mutations,
      receive: this.#receive,
      snapshots: this.#snapshots,
    })
  }

  onHandleEvent<Event extends keyof RegistryHandleEvents>(
    name: Event,
    listener: (event: RegistryHandleEvents[Event]) => void,
  ): () => void {
    return this.#snapshots.onHandleEvent(name, listener)
  }

  openStaged<T>(groupID: string, fn: OpenStagedFn<T>): Promise<T> {
    return this.#durableOpen.openStaged(groupID, fn)
  }

  withHandle<T>(params: WithHandleParams<T, TScope>): Promise<T> {
    return this.#mutations.withHandle(params)
  }

  withReceiveHandle<T>(groupID: string, fn: ReceiveFn<T>): Promise<T> {
    return this.#receive.withReceiveHandle(groupID, fn)
  }

  flushReceives(groupID: string): Promise<void> {
    return this.#receive.flushReceives(groupID)
  }

  async dispose(): Promise<void> {
    this.#core.disposed = true
    this.#reload.dispose()
    for (const entry of this.#core.entries.values()) {
      entry.receiverTimer?.cancel()
      entry.receiverTimer = null
    }
    const checks = [...this.#core.entries]
      .filter(([, entry]) => entry.uncertainOpen != null)
      .map(([groupID, entry]) => {
        let finish: () => void = () => {}
        const done = new Promise<void>((resolve) => {
          finish = resolve
        })
        const task = this.#receive.scheduleReceiveFlushTask.call(
          this,
          async () => {
            try {
              await this.#durableOpen.resolveUncertainOpen(groupID, entry)
            } finally {
              finish()
            }
          },
          0,
        )
        return { task, done }
      })
    const drain = Promise.all([
      ...this.#durableOpen.uncertainReads,
      ...checks.map((check) => check.done),
    ])
      .then(() =>
        Promise.all([
          ...[...this.#core.entries.keys()]
            .filter((groupID) => this.#core.entries.get(groupID)?.uncertainOpen == null)
            .map((groupID) => this.flushReceives(groupID)),
          ...this.#receive.receiverWrites,
        ]),
      )
      .catch((error: unknown) => {
        this.#core.logger.error('dispose: receive drain failed', { error })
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
    for (const [groupID, entry] of this.#core.entries) {
      if (entry.receiverDirty === 0) continue
      this.#core.logger.error('dispose: unpersisted receive generations', {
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

  encrypt(params: EncryptMessageParams): Promise<Uint8Array> {
    return this.#senderLease.encrypt(params)
  }

  awaitRowOwner(groupID: string): Promise<void> {
    return this.#senderLease.awaitRowOwner(groupID)
  }

  readHandle<T>({ groupID, fn, scope }: ReadHandleParams<T, TScope>): Promise<T> {
    const options = { scope }

    try {
      this.#durableOpen.throwIfUncertainOpen(groupID)
    } catch (error) {
      return Promise.reject(error)
    }
    const intent = this.#core.entries.get(groupID)?.intent
    if (intent != null && intent.scope === options?.scope) {
      if (intent.deleted || intent.handle == null)
        return Promise.reject(new MissingGroupMLSStateError(groupID))
      return Promise.resolve(
        intent.handle.clone({
          resolveControllerChain: this.#core.resolverFor(intent.scope),
        }),
      ).then((handle) => {
        this.#durableOpen.throwIfUncertainOpen(groupID)
        return fn(handle)
      })
    }
    if (
      options?.scope != null &&
      options.scope !== this.#core.scopes.base &&
      this.#core.entries.get(groupID)?.handle == null
    ) {
      return this.#lifecycle
        .restoreShared({
          scope: options.scope,
          groupID,
          generation: this.#core.generation(groupID),
        })
        .then(({ handle }) => {
          this.#durableOpen.throwIfUncertainOpen(groupID)
          return fn(handle)
        })
    }
    return this.#mutations
      .withLockedHandle({
        groupID,
        scope: options?.scope,
        fn: async (entry, scope) => ({
          result: (entry.handle as GroupHandle).clone({
            resolveControllerChain: this.#core.resolverFor(scope),
          }),
          persist: false,
        }),
      })
      .then((handle) => {
        this.#durableOpen.throwIfUncertainOpen(groupID)
        return fn(handle)
      })
  }

  isTransactionBound(scope: TScope): boolean {
    return this.#core.scopes.isTransactionBound(scope)
  }

  async readCommitted<TValue>({
    groupID,
    fn,
  }: {
    groupID: string
    fn: (handle: GroupHandle) => TValue | Promise<TValue>
  }): Promise<TValue> {
    const store = await this.#core.scopes.store(this.#core.scopes.base)
    const row = await store.get(groupID)
    if (row == null || row.deleted) throw new MissingGroupMLSStateError(groupID)
    const handle = await restoreGroupState({
      serialized: row.serialized,
      crypto: this.#core.crypto,
      resolveControllerChain: this.#core.resolverFor(this.#core.scopes.base),
    })
    restrictSender(handle)
    return fn(handle)
  }

  async isPersistedEpoch(params: IsPersistedEpochParams<TScope>): Promise<boolean> {
    const store = await this.#core.scopes.store(params.scope)
    const row = await store.get(params.groupID)
    return row != null && !row.deleted && storedEpoch(row) === params.epoch
  }

  readControlSnapshot(groupID: string, options?: { scope?: TScope }): Promise<ControlSnapshot> {
    return this.#snapshots.readControlSnapshot(groupID, options)
  }

  withHandleReplacing<T>(params: WithHandleReplacingParams<T, TScope>): Promise<T> {
    return this.#mutations.withHandleReplacing(params)
  }

  withHandleReplacingInTransaction<T>(
    params: WithHandleReplacingInTransactionParams<T, TScope>,
  ): Promise<T> {
    return this.#mutations.withHandleReplacingInTransaction(params)
  }

  holdGroupWrites<T>(params: HoldGroupWritesParams<T>): Promise<T> {
    return this.#mutations.holdGroupWrites(params)
  }

  groupEpoch(groupID: string): number | null {
    return this.#snapshots.groupEpoch(groupID)
  }

  handleLineage(groupID: string): number {
    return this.#snapshots.handleLineage(groupID)
  }

  onHandleDisplaced(listener: (groupID: string) => void): () => void {
    return this.#snapshots.onHandleDisplaced(listener)
  }

  groupAdmission(groupID: string): SendAdmission {
    return this.#snapshots.groupAdmission(groupID)
  }

  onEpochChanged(listener: EpochChangeListener): () => void {
    return this.#snapshots.onEpochChanged(listener)
  }

  onDecryptFailure(listener: (failure: DecryptFailure) => void): () => void {
    return this.#snapshots.onDecryptFailure(listener)
  }

  reportDecryptFailure(failure: DecryptFailure): void {
    this.#snapshots.reportDecryptFailure(failure)
  }

  onStateMismatch(listener: (mismatch: StateMismatch) => void): () => void {
    return this.#snapshots.onStateMismatch(listener)
  }

  reportStateMismatch(mismatch: StateMismatch): void {
    this.#snapshots.reportStateMismatch(mismatch)
  }

  invalidate(groupID: string): void {
    this.#snapshots.invalidate(groupID)
  }

  reload(groupID: string): GroupReload {
    return this.#reload.reload(groupID)
  }

  replaceHandle(params: ReplaceHandleParams<TScope>): Promise<boolean> {
    return this.#lifecycle.replaceHandle(params)
  }

  deleteHandle(params: DeleteHandleParams<TScope>): Promise<void> {
    return this.#lifecycle.deleteHandle(params)
  }

  seed(params: SeedParams<TScope>): Promise<void> {
    return this.#lifecycle.seed(params)
  }

  async settled(groupID: string): Promise<void> {
    const entry = this.#core.entries.get(groupID)
    if (entry?.writeGate != null) await entry.writeGate
    if (entry?.intent != null) await entry.intent.settled
  }

  async refresh(groupID: string): Promise<void> {
    await this.#lifecycle.loadRow({
      scope: this.#core.scopes.base,
      groupID,
      generation: this.#core.generation(groupID),
    })
  }
}
