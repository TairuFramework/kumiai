import { normalizeDID } from '@kokuin/token'
import { decodeClientState, restrictCommitAuthoring } from '@kumiai/mls'
import type { ControlSnapshot, ForkHalt, SafetyHold } from '@kumiai/rpc'
import {
  assertOpenedDeliveryEntry,
  bindDurableClock,
  OpenedDeliveryReentryError,
  PeerRemovedError,
  requireOpenedDeliveryContext,
} from '@kumiai/rpc'
import { getRetryDelay } from '@sozai/async'

import { finaliseAppSettlementsResult } from '../app-settlement.js'
import { bindRegistryCheckpoint } from '../checkpoint.js'
import { retirementDomain } from '../closing-preparation.js'
import { createDeviceCleanup } from '../device-cleanup.js'
import { bindDeviceLifecycleState, type DeviceLifecycleState } from '../device-lifecycle.js'
import { validateDevicePackages } from '../device-packages.js'
import { groupDurableVersion } from '../durable-clock.js'
import type { ClosingPreparation, Prepared } from '../entry-capability.js'
import {
  type AccountedGroupObservation,
  coordinatorBinding,
  type EntryReads,
  entryCapability,
  entryReadsAttempt,
} from '../entry-capability.js'
import { bindGroupBatchOptions } from '../group-batch-binding.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import {
  assertStoredOpenedEntry,
  bindRegistryOpenedContext,
  handoffStoredOpened,
  joinStoredOpened,
  prepareStoredOpened,
  releaseRegistryRetainedIngress,
  storedOpenedDeliveryContext,
} from '../opened-delivery.js'
import {
  BackupRestoreDeclarationError,
  DisplacedGroupHandleError,
  GroupControlUnsettledError,
  GroupStateConflictError,
  GroupUnavailableError,
  RegistryRetiringError,
  SeedAdmissionRefusedError,
  SpentSetCorruptError,
  StorageOutcomeUnknownError,
} from '../persistence-errors.js'
import type {
  GroupKey,
  GroupLifetime,
  GroupStores,
  GroupTransaction,
} from '../persistence-types.js'
import { groupCondition, groupConditionWriter } from '../safety-conditions.js'
import { assertNotTerminal } from '../terminal-admission.js'
import { createRegistryAccess, type RegistryOwner } from './access.js'
import { scheduleRegistryAccounting } from './accounting.js'
import { bindRegistryStreamingOpen, registryStreamingOpen } from './app-open-binding.js'
import { admissionFor, type ColdEnvironment, loadValidatedGroup } from './cold.js'
import { bindRegistryControlBatch, registryControlBatch } from './control-batch.js'
import { registryReceiveSlots, setReceiveBase } from './live-receive.js'
import {
  committedNext,
  createLiveSlot,
  type LiveSlot,
  leaseReaders,
  registryLiveSend,
  registryMaintenanceGates,
  sendCompatible,
} from './live-send.js'
import {
  bindRegistryRecoveryCoordinator,
  configureRegistryRecoveryCommands,
} from './recovery-coordinator.js'
import { eligibilityOf, type Reservation } from './reserve.js'
import { createRegistryRestore, restoreRegistryCandidate, restoreRegistryState } from './restore.js'
import { deleteIncarnations } from './retired.js'
import {
  assertRetirementDrained,
  bindRegistryRetirement,
  createRegistryRetirement,
  type RetirementSlot,
  RetirementWorkChangedError,
} from './retirement.js'
import { createRegistryRuntime, createRegistrySafetyLatch } from './runtime.js'
import { accountedAdministrativeVersion, accountedRuntime } from './runtime-facts.js'
import {
  bindRegistrySafety,
  type RegistrySwitchBlock,
  RetainedTrustUnavailableError,
  readRetainedTrust,
  trustUnavailableWriter,
} from './safety.js'
import { createRegistrySeed } from './seed.js'
import { readRecoverySource } from './source.js'
import { SourceCleanup, type TeardownLedger } from './source-cleanup.js'
import { copyControlCommands } from './source-control-commands.js'
import { registerSourceLoader, sourceCryptoScope } from './source-crypto-commands.js'
import {
  admitOwnedSource,
  bindRegistrySourceExecutor,
  createSourceExecutor,
  issueSourceWireGate,
  registrySourceExecutor,
  releaseRegistrySourceExecutor,
} from './source-executor.js'
import type { DeviceLifecycle } from './source-executor-types.js'
import { createRegistrySwitch } from './switch.js'
import type {
  GroupHandleRegistry,
  GroupHandleRegistryParams,
  RegistryHandleAccess,
} from './types.js'
import { registryOptions } from './validation.js'

type GroupSlot = RetirementSlot & {
  admissionListeners: Map<number, Set<(committedNext: number) => void>>
  pendingHandoff: Reservation | null
  live: LiveSlot
  load: { generation: number; promise: Promise<RegistryHandleAccess> } | null
}
function decodedState(bytes: Uint8Array) {
  const state = decodeClientState(bytes)
  if (state === undefined) throw new GroupUnavailableError({ reason: 'invalid' })
  return state
}
const REGISTRY_LOAD_RETRIES_MAX = 8
// Host-retained errors must never expose a slot's private state.
const staleRegistryGenerations = new WeakMap<object, { slot: object; generation: number }>()
class StaleRegistryGeneration extends Error {
  constructor(slot: object, generation: number) {
    super('Registry load superseded')
    staleRegistryGenerations.set(this, { slot, generation })
  }
}
class DeleteDrainChanged extends Error {}

export const registryHandoffReaders = new WeakMap<
  GroupHandleRegistry,
  (groupID: string) => boolean
>()

const liveRegistries = new WeakMap<object, GroupHandleRegistry>()

export function createGroupHandleRegistry<TTx extends GroupTransaction>(
  params: GroupHandleRegistryParams<TTx>,
): GroupHandleRegistry {
  const { persistence } = params
  const packages = validateDevicePackages(persistence, params.packages)
  if (params.openedHandler !== undefined && params.deliverOpened !== undefined)
    throw new TypeError('Opened handler and raw callback are mutually exclusive')
  if (params.openedHandler !== undefined || params.deliverOpened !== undefined)
    requireOpenedDeliveryContext(params.openedDeliveryContext)
  if (!params.providerID || params.providerID !== persistence.providerID)
    throw new GroupStateConflictError('Registry provider mismatch')
  if (normalizeDID(params.recovery.identity.id) !== normalizeDID(persistence.ownerDID))
    throw new GroupStateConflictError('Registry owner mismatch')
  const registeredCapability = entryCapability(persistence.groups)
  const binding = coordinatorBinding(persistence.groups)
  if (registeredCapability === null || binding === null)
    throw new GroupStateConflictError('Registry requires registered entry capability')
  registeredCapability.assertRoot()
  if (liveRegistries.has(binding))
    throw new GroupStateConflictError('Coordinator already has a live registry')
  bindGroupBatchOptions(binding, params.batch)
  const capability = registeredCapability
  const registryBinding = binding
  const environment: ColdEnvironment = {
    ownerDID: persistence.ownerDID,
    recovery: { ...params.recovery, options: registryOptions(params.recovery.options) },
    restore: (record, scope) => restoreRegistryState(record, environment.recovery, scope),
    withPrivateRestore: privateRestoreBoundary(),
  }
  const publicCrypto = environment.recovery.options.crypto
  const slots = new Map<string, GroupSlot>()
  const latches = new Map<string, ReturnType<typeof createRegistrySafetyLatch>>()
  const keyID = (key: GroupKey) => JSON.stringify([key.groupID, key.incarnation])
  const held = (key: GroupKey): SafetyHold => latches.get(keyID(key))?.held() ?? null
  function safetyLatch(key: GroupKey) {
    const id = keyID(key)
    let value = latches.get(id)
    if (value === undefined) {
      value = createRegistrySafetyLatch()
      latches.set(id, value)
    }
    return value
  }
  function latch(key: GroupKey, reason: NonNullable<SafetyHold>): void {
    if (disposed) return
    groupSlot(key.groupID)
    safetyLatch(key).latch(reason)
  }
  function reportHold(key: GroupKey, halt: ForkHalt): void {
    if (disposed) return
    groupSlot(key.groupID)
    safetyLatch(key).report(halt, true)
  }
  function observeHold(key: GroupKey, control: ControlSnapshot): void {
    if (control.forkHalt?.producer === 'app-report') safetyLatch(key).report(control.forkHalt)
    else if (control.forkHalt !== null) latch(key, 'fork-halted')
    if (control.recoveryUnavailable !== null) latch(key, 'recovery-unavailable')
  }
  const persistTrustUnavailable = trustUnavailableWriter({ entry: capability, latch, observeHold })
  const persistGroupCondition = groupConditionWriter({ entry: capability, latch })
  async function diagnoseFailure(error: unknown): Promise<void> {
    if (
      !(error instanceof SpentSetCorruptError) &&
      !(error instanceof RetainedTrustUnavailableError)
    )
      return
    try {
      if (error instanceof SpentSetCorruptError) {
        if (error.key !== undefined)
          await persistGroupCondition(error.key, 'spent-set-corrupt', null)
      } else await persistTrustUnavailable(error.key)
    } catch (failure) {
      if (failure instanceof GroupUnavailableError && failure.reason === 'invalid') throw failure
      // Failed persistence leaves the latch and original trust diagnosis authoritative.
    }
  }
  function privateRestoreBoundary(
    owner?: RegistryOwner,
  ): NonNullable<ColdEnvironment['withPrivateRestore']> {
    return async (record, restore) => {
      const slot = groupSlot(record.groupID)
      const generation = slot.generation
      const previous = owner ?? slot.owner
      try {
        return await restore()
      } catch (error) {
        if (error instanceof PeerRemovedError) throw error
        // A failed old restore must not clear a replacement owner.
        if (slot.owner === previous && slot.generation === generation) {
          invalidateAccess(slot, false)
          publish(slot, previous)
        }
        await diagnoseFailure(error)
        throw error
      }
    }
  }
  const diagnosing = new Set<string>()
  function diagnoseObservation(observation: AccountedGroupObservation): void {
    const key = observation.activeKey
    // Readable trust already passed the surviving spent-set check when it was opened.
    if (
      key === null ||
      observation.condition === 'spent-set-corrupt' ||
      (observation.trustStatus === 'readable' && observation.trust !== null)
    )
      return
    const id = keyID(key)
    if (diagnosing.has(id)) return
    diagnosing.add(id)
    const pending = (async () => {
      try {
        const slot = slots.get(key.groupID)
        const generation = slot?.generation
        await scheduleRegistryAccounting({
          capability,
          binding: registryBinding,
          key,
          source: 'trust',
          signal: finaliserStop.signal,
          current: () => !closing && slots.get(key.groupID)?.generation === generation,
          read: async (reads) => {
            const lifetime = await reads.lifetime()
            if (lifetime?.groupID === key.groupID && lifetime.activeIncarnation === key.incarnation)
              await readRetainedTrust(reads, key)
          },
        })
      } catch (error) {
        await diagnoseFailure(error)
      } finally {
        diagnosing.delete(id)
      }
    })()
    // Observations are advisory. Only the typed diagnosis can install a hold.
    void track(pending).catch(() => {})
  }
  const observers = new Set<() => void>()
  const inflight = new Set<Promise<unknown>>()
  let closing = false
  let disposed = false
  let disposal: Promise<void> | null = null
  const initialFinalisers = new Map<string, Promise<void>>()
  const finaliserStop = new AbortController()
  let starting: Promise<void> | null = null
  let started = false
  const lifecycleState: DeviceLifecycleState = { phase: 'pristine', restoreDeclared: false }
  bindDeviceLifecycleState(registryBinding, lifecycleState)
  let declaration: Promise<void> | null = null
  const restore = createRegistryRestore({ persistence, signal: finaliserStop.signal })
  const lifecycle: DeviceLifecycle = {
    beforeUse() {
      return track(
        (async () => {
          capability.assertRoot()
          assertOpen()
          // Claim use synchronously, before startup or any owner acquisition can yield.
          if (lifecycleState.phase === 'pristine') lifecycleState.phase = 'starting'
          if (lifecycleState.phase === 'declaring') {
            if (declaration === null) await initialise()
            else await declaration
          }
          assertOpen()
          await initialise()
          lifecycle.assertCurrent()
        })(),
      )
    },
    assertCurrent() {
      assertOpen()
      if (lifecycleState.restoreDeclared)
        throw new GroupUnavailableError({ reason: 'restore-pending' })
    },
  }
  const cleanup = createDeviceCleanup({
    persistence,
    packages,
    signal: finaliserStop.signal,
    assertDeviceNetwork: () => lifecycle.assertCurrent(),
  })
  function declareRestoredFromBackup(): Promise<void> {
    try {
      capability.assertRoot()
      assertOpen()
      if (lifecycleState.phase !== 'pristine' && lifecycleState.phase !== 'declaring')
        throw new TypeError('Backup restore must be declared before device use')
      lifecycleState.restoreDeclared = true
      lifecycleState.phase = 'declaring'
      if (declaration !== null) return declaration
      const pending = track(
        restore.declare().catch((cause: unknown) => {
          throw new BackupRestoreDeclarationError(cause)
        }),
      )
      declaration = pending
      void pending.catch(() => {
        // Proof has settled. A retry needs fresh storage authority.
        if (declaration === pending) declaration = null
      })
      return pending
    } catch (error) {
      return Promise.reject(error)
    }
  }
  function assertOpen(): void {
    if (capability.failureSignal?.aborted) throw capability.failureSignal.reason
    if (closing) throw new DisplacedGroupHandleError('Registry is disposed')
  }
  function track<TResult>(pending: Promise<TResult>): Promise<TResult> {
    inflight.add(pending)
    void pending.then(
      () => inflight.delete(pending),
      () => inflight.delete(pending),
    )
    return pending
  }
  async function start(): Promise<void> {
    await lifecycle.beforeUse()
  }
  async function initialise(): Promise<void> {
    capability.assertRoot()
    if (started) return
    if (starting !== null) return await starting
    starting = (async () => {
      const device = await persistence.load()
      assertOpen()
      if (device.restoreWork !== null) {
        lifecycleState.restoreDeclared = true
        lifecycleState.phase = 'declaring'
        declaration ??= Promise.resolve()
      }
      if (lifecycleState.restoreDeclared && device.restoreWork === null)
        throw new GroupUnavailableError({ reason: 'restore-pending' })
      await restore.resumeQuarantine()
      const lifetimes = await persistence.groups.list()
      assertOpen()
      if (lifetimes.some((value) => value.restorePending))
        throw new GroupUnavailableError({ reason: 'restore-pending' })
      for (const lifetime of lifetimes) {
        const pending = track(finaliseGroup(lifetime))
        initialFinalisers.set(lifetime.groupID, pending)
        void pending.catch(() => {})
      }
      started = true
      lifecycleState.phase = 'started'
      cleanup.kick()
    })()
    try {
      await starting
    } finally {
      starting = null
    }
  }
  async function finaliseGroup(initial: GroupLifetime): Promise<void> {
    const groupID = initial.groupID
    let retrying = false
    let delay = 100
    for (;;) {
      if (finaliserStop.signal.aborted) throw finaliserStop.signal.reason
      try {
        const lifetime = retrying ? await persistence.groups.load(groupID) : initial
        retrying = true
        if (lifetime === null) return
        for (let incarnation = 1; incarnation <= lifetime.latestIncarnation; incarnation++) {
          // Terminal rows belong to the saved-handler drain and its clearing transaction.
          const result = await finaliseAppSettlementsResult({
            persistence: persistence.groups,
            key: { groupID, incarnation },
          })
          if (result.kind === 'restore-pending') return
        }
        return
      } catch (error) {
        if (capability.failureSignal?.aborted) throw capability.failureSignal.reason
        if (closing) throw error
        await new Promise<void>((resolve, reject) => {
          const signal = finaliserStop.signal
          const timer = setTimeout(() => {
            signal.removeEventListener('abort', abort)
            resolve()
          }, delay)
          const abort = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', abort)
            reject(signal.reason)
          }
          signal.addEventListener('abort', abort, { once: true })
        })
        delay = getRetryDelay(
          {
            maxAttempts: 1,
            backoff: { initialMs: delay, multiplier: 2, maxMs: 15000, jitter: false },
          },
          2,
        )
      }
    }
  }
  async function settleAppPublications(groupID: string): Promise<void> {
    capability.assertRoot()
    return await track(settleAppPublicationsOwned(groupID))
  }
  async function settleAppPublicationsOwned(groupID: string): Promise<void> {
    // Completion must neither claim source use nor recursively start the device.
    if (lifecycleState.phase === 'declaring') return
    if (!started) {
      if ((await persistence.load()).restoreWork !== null) return
      const lifetime = await persistence.groups.load(groupID)
      if (lifetime === null || lifetime.restorePending) return
      await finaliseGroup(lifetime)
    }
    await initialFinalisers.get(groupID)
  }
  function notifyAdmission(slot: GroupSlot, key: GroupKey, next: number): void {
    for (const listener of slot.admissionListeners.get(key.incarnation) ?? []) {
      try {
        listener(next)
      } catch {
        /* Advisory listener. */
      }
    }
  }
  function groupSlot(groupID: string): GroupSlot {
    let slot = slots.get(groupID)
    if (slot === undefined) {
      let retiring: RetirementSlot['retirement'] = null
      let slotRef!: GroupSlot
      slot = {
        generation: 0,
        retirementGeneration: 0,
        lastRetirementKey: null,
        // Retirement starts before its drain, so waiting seals must be cancelled here.
        get retirement() {
          return retiring
        },
        set retirement(value) {
          retiring = value
          if (value !== null) {
            slotRef.pendingHandoff = null
            slotRef.live.cancellation.abort(new RegistryRetiringError({ key: value.key }))
            slotRef.owner?.maintenance?.retire()
          } else {
            slotRef.live.cancellation = new AbortController()
            slotRef.owner?.maintenance?.resume()
          }
        },
        admissionListeners: new Map(),
        pendingHandoff: null,
        live: createLiveSlot(),
        owner: null,
        hooks: null,
        load: null,
      }
      slotRef = slot
      slots.set(groupID, slot)
      const observedSlot = slot
      const accountingChecks = new WeakMap<AccountedGroupObservation, () => void>()
      const notifications = new WeakMap<AccountedGroupObservation, () => void>()
      const projections = new WeakMap<
        AccountedGroupObservation,
        {
          observation: AccountedGroupObservation
          projected: Awaited<ReturnType<typeof accountedRuntime>>
        }
      >()
      const unsubscribe = capability.observe(
        groupID,
        (observation) => {
          if (observation.stateStatus === 'unobserved') {
            observedSlot.generation++
            const previous = observedSlot.owner
            if (previous !== null) {
              previous.cacheValid = false
              const version = accountedAdministrativeVersion(observation, previous.key)
              if (version !== null) {
                previous.snapshot = { ...previous.snapshot, stateVersion: version }
                const dispatch = previous.runtime.install(previous.snapshot)
                if (dispatch !== undefined) notifications.set(observation, dispatch)
              }
            }
            return
          }
          if (
            observation.activeKey !== null &&
            observation.controlStatus === 'readable' &&
            observation.control !== null
          ) {
            observeHold(observation.activeKey, observation.control)
          }
          if (
            observation.activeKey !== null &&
            (observation.condition === 'spent-set-corrupt' ||
              observation.trustStatus === 'spent-set-corrupt')
          )
            latch(observation.activeKey, 'spent-set-corrupt')
          const previous = observedSlot.owner
          observedSlot.generation++
          if (previous !== null) previous.cacheValid = false
          const prepared = projections.get(observation)
          const projected =
            prepared !== undefined && sameStoredValue(prepared.observation, observation)
              ? prepared.projected
              : null
          projections.delete(observation)
          if (previous === null) {
            const handoff = observedSlot.pendingHandoff
            const key = observation.activeKey
            const generation = observedSlot.generation
            if (handoff !== null && key?.incarnation !== handoff.identity.incarnation)
              observedSlot.pendingHandoff = null
            if (key !== null) {
              // Read only after lane release, just as owner-version accounting does.
              accountingChecks.set(observation, () => {
                const current = () =>
                  !closing &&
                  observedSlot.retirement === null &&
                  observedSlot.owner === null &&
                  observedSlot.generation === generation
                const check = scheduleRegistryAccounting({
                  capability,
                  binding: registryBinding,
                  key,
                  source: 'handoff',
                  signal: finaliserStop.signal,
                  current,
                  read: async (reads) => {
                    const record = await reads.state(key.incarnation)
                    if (
                      closing ||
                      observedSlot.owner !== null ||
                      observedSlot.generation !== generation
                    )
                      return
                    if (
                      record !== null &&
                      !record.deleted &&
                      record.state !== null &&
                      record.version === observation.activeVersion
                    )
                      notifyAdmission(
                        observedSlot,
                        key,
                        committedNext({ ...record, state: record.state }),
                      )
                    if (
                      handoff === null ||
                      observedSlot.pendingHandoff !== handoff ||
                      observation.activeVersion === null ||
                      observation.activeVersion <= handoff.envelope.version
                    )
                      return
                    let keep = false
                    if (
                      record !== null &&
                      !record.deleted &&
                      record.state !== null &&
                      sameStoredValue(record.state, handoff.envelope.saved.state)
                    ) {
                      const handle = restrictCommitAuthoring(
                        await environment.restore({ ...record, state: record.state }),
                      )
                      keep =
                        sendCompatible(
                          handoff.envelope.saved,
                          { ...record, state: record.state },
                          handoff.eligibility,
                          eligibilityOf(handle.state, handle.ownLeafLapsed()),
                        ) &&
                        !closing &&
                        observedSlot.owner === null &&
                        observedSlot.generation === generation
                    }
                    if (!keep && observedSlot.pendingHandoff === handoff)
                      observedSlot.pendingHandoff = null
                  },
                }).catch(() => {
                  if (current() && observedSlot.pendingHandoff === handoff)
                    observedSlot.pendingHandoff = null
                })
                observedSlot.live.inflight.add(check)
                void check.then(() => observedSlot.live.inflight.delete(check))
              })
            }
            return
          }
          const version = observation.activeVersion
          if (version !== null && observation.activeKey?.incarnation === previous.key.incarnation) {
            if (
              previous.expected.has(version) ||
              version > (previous.maintenance?.classifiedVersion ?? 0)
            ) {
              const check = previous.maintenance?.observed(
                version,
                () => observedSlot.owner === previous,
              )
              if (check !== undefined) accountingChecks.set(observation, check)
            }
          }
          if (
            observation.activeKey?.incarnation === previous.key.incarnation &&
            observation.trustStatus === 'spent-set-corrupt'
          ) {
            previous.snapshot = {
              ...previous.snapshot,
              available: false,
              condition: 'spent-set-corrupt',
            }
            previous.admission = {
              epoch: previous.snapshot.epoch,
              admissible: false,
              reason: held(previous.key) ?? 'spent-set-corrupt',
            }
            previous.maintenance?.changed()
            const dispatch = previous.runtime.install(previous.snapshot)
            if (dispatch !== undefined) notifications.set(observation, dispatch)
            return
          }
          if (
            projected === null ||
            observation.trust === null ||
            projected.snapshot.incarnation !== previous.key.incarnation
          ) {
            previous.maintenance?.cancel(
              new DisplacedGroupHandleError('Registry owner displaced'),
              true,
            )
            observedSlot.pendingHandoff = null
            observedSlot.live.base = null
            observedSlot.live.cancellation.abort(
              new DisplacedGroupHandleError('Registry owner displaced'),
            )
            observedSlot.owner = null
            const dispatch = previous.runtime.install(null)
            if (dispatch !== undefined) notifications.set(observation, dispatch)
            return
          }
          previous.acceptedTrust = observation.trust
          previous.snapshot = projected.snapshot
          previous.admission = projected.admission
          previous.maintenance?.changed()
          const dispatch = previous.runtime.install(projected.snapshot)
          if (dispatch !== undefined) notifications.set(observation, dispatch)
        },
        (observation) => {
          accountingChecks.get(observation)?.()
          accountingChecks.delete(observation)
          const dispatch = notifications.get(observation)
          notifications.delete(observation)
          dispatch?.()
          if (observation.stateStatus !== 'unobserved') diagnoseObservation(observation)
        },
        async (observation) => {
          if (observation.stateStatus === 'unobserved') return
          const owned = copyStoredValue(observation)
          projections.set(observation, {
            observation: owned,
            projected: await accountedRuntime({
              observation: owned,
              groupID,
              ownerDID: environment.ownerDID,
              previous: observedSlot.owner?.acceptedTrust ?? null,
              crypto: publicCrypto,
            }),
          })
        },
      )
      observers.add(unsubscribe)
    }
    return slot
  }
  function invalidate(slot: GroupSlot): void {
    if (slot.owner !== null)
      registrySourceExecutor(registry).control.invalidate(
        slot.owner.key,
        new DisplacedGroupHandleError('Registry owner invalidated'),
      )
    slot.generation++
    slot.live.base = null
    slot.live.cancellation.abort(new DisplacedGroupHandleError('Registry owner invalidated'))
    slot.owner?.maintenance?.cancel(
      new DisplacedGroupHandleError('Registry owner invalidated'),
      true,
    )
    slot.owner = null
  }
  function invalidateAccess(slot: GroupSlot, displaced: boolean): void {
    if (slot.retirement !== null && !displaced && slot.owner !== null) slot.owner.cacheValid = false
    else invalidate(slot)
  }
  function publish(slot: GroupSlot, previous: RegistryOwner | null): void {
    if (previous !== null && previous !== slot.owner) previous.runtime.publish(null)
    if (slot.owner !== null) slot.owner.runtime.publish(slot.owner.snapshot)
  }
  const switchBlockListeners = new Map<string, Set<(block: RegistrySwitchBlock | null) => void>>()
  function assertLifecycleEntry(key: GroupKey | (() => GroupKey)): void {
    if (typeof key === 'function') {
      // Ordinary acceptance must not read candidate identity before relinquishment.
      try {
        assertOpenedDeliveryEntry(params.openedDeliveryContext)
        assertStoredOpenedEntry(registryBinding)
      } catch (error) {
        if (!(error instanceof OpenedDeliveryReentryError)) throw error
        assertLifecycleEntry(key())
      }
      return
    }
    assertOpenedDeliveryEntry(params.openedDeliveryContext, { key })
    assertStoredOpenedEntry(registryBinding, key)
  }
  function publishSwitchBlock(groupID: string, block: RegistrySwitchBlock | null): void {
    for (const sink of switchBlockListeners.get(groupID) ?? []) sink(block)
  }
  async function readSwitchBlock(key: GroupKey): Promise<RegistrySwitchBlock | null> {
    return capability.read(key.groupID, async (reads) => {
      const lifetime = await reads.lifetime()
      for (
        let incarnation = 1;
        incarnation <= Math.min(lifetime?.latestIncarnation ?? key.incarnation, key.incarnation);
        incarnation++
      ) {
        const source = { groupID: key.groupID, incarnation }
        const pending = (await reads.pendingFrames(incarnation)).length
        if (pending !== 0) return { key: source, reason: 'opened-records', pending }
        let publications = 0
        for (const entry of await reads.outbox(incarnation))
          if ((await reads.settlement(incarnation, entry.seq)) !== null) publications++
        if (publications !== 0)
          return { key: source, reason: 'publication-settlement', pending: publications }
      }
      return null
    })
  }
  async function drainOpened(key: GroupKey): Promise<void> {
    const context =
      params.openedDeliveryContext ?? storedOpenedDeliveryContext(registryBinding, key)
    if (context === undefined) {
      // A missing dispatcher retains durable work until another exact-key service completes it.
      while (
        (await capability.read(key.groupID, (reads) => reads.pendingFrames(key.incarnation)))
          .length !== 0
      ) {
        if (capability.failureSignal?.aborted) throw capability.failureSignal.reason
        await new Promise<void>((resolve) => setTimeout(resolve, 100))
      }
      return
    }
    await joinStoredOpened({
      persistence: persistence.groups,
      key,
      openedDeliveryContext: context,
      deliver: params.deliverOpened,
      openedHandler: params.openedHandler,
    })
  }
  async function drainRetirementOpened(key: GroupKey): Promise<void> {
    let refresh = Promise.resolve()
    const update = () => {
      refresh = refresh.then(async () =>
        publishSwitchBlock(key.groupID, await readSwitchBlock(key)),
      )
      void refresh.catch(() => {})
    }
    const unsubscribe = capability.observe(key.groupID, () => {}, update)
    try {
      update()
      await refresh
      const lifetime = await capability.read(key.groupID, (reads) => reads.lifetime())
      for (
        let incarnation = 1;
        incarnation <= Math.min(lifetime?.latestIncarnation ?? key.incarnation, key.incarnation);
        incarnation++
      ) {
        const source = { groupID: key.groupID, incarnation }
        await drainOpened(source)
        const result = await finaliseAppSettlementsResult({
          persistence: persistence.groups,
          key: source,
        })
        if (result.kind === 'terminal') {
          await drainOpened(source)
          await persistence.groups.ports(source).outbox.clear()
        }
      }
      await settleAppPublications(key.groupID)
      update()
      await refresh
    } finally {
      unsubscribe()
    }
  }
  const ledgers = new Set<TeardownLedger>()
  const cleanupScheduling = new SourceCleanup()
  const retirement = createRegistryRetirement({
    ledgers,
    schedule: (ledger) => cleanupScheduling.schedule(ledger),
    finished: (key) => releaseRegistryRetainedIngress(registry, key),
    async prepare(key) {
      publishSwitchBlock(key.groupID, await readSwitchBlock(key))
      const lifetime = await capability.read(key.groupID, (reads) => reads.lifetime())
      for (
        let incarnation = 1;
        incarnation <= Math.min(lifetime?.latestIncarnation ?? key.incarnation, key.incarnation);
        incarnation++
      )
        await finaliseAppSettlementsResult({
          persistence: persistence.groups,
          key: { groupID: key.groupID, incarnation },
        })
      await prepareStoredOpened(registryBinding, key)
      const block = await readSwitchBlock(key)
      publishSwitchBlock(key.groupID, block)
      return { remaining: block?.pending ?? 0 }
    },
    slot: groupSlot,
    assertEntry: assertLifecycleEntry,
    handoff: (key) => handoffStoredOpened(registryBinding, key),
    drainOpened: drainRetirementOpened,
    async drain(groupID) {
      await settleAppPublications(groupID)
      const slot = groupSlot(groupID)
      await Promise.all([
        capability.read(groupID, async () => {}),
        Promise.allSettled([...slot.live.inflight]),
      ])
    },
    displace(slot, key) {
      const previous = slot.owner
      if (previous?.key.incarnation === key.incarnation) {
        previous.maintenance?.cancel(new DisplacedGroupHandleError('Registry owner retired'), true)
        groupSlot(key.groupID).pendingHandoff = null
        slot.owner = null
        previous.runtime.publish(null)
      }
    },
    failureSignal: capability.failureSignal,
  })
  async function load(
    reads: EntryReads,
    groupID: string,
    slot: GroupSlot,
    generation = slot.generation,
    admittedOwner?: RegistryOwner,
    assertMutationSafety?: () => void,
  ) {
    function assertLoadCurrent(): void {
      if (capability.failureSignal?.aborted) throw capability.failureSignal.reason
      if (admittedOwner !== undefined) {
        if (slot.owner !== admittedOwner)
          throw new DisplacedGroupHandleError('Registry owner is no longer current')
      } else if (slot.generation !== generation) throw new StaleRegistryGeneration(slot, generation)
    }
    assertLoadCurrent()
    let restoredLapsed: boolean | undefined
    const { value, control } = await loadValidatedGroup(
      reads,
      groupID,
      slot.owner?.cacheValid ? slot.owner.value : null,
      {
        ...environment,
        restore: async (record) => {
          if (record.terminal) throw new PeerRemovedError()
          const current = slot.owner
          if (current?.key.incarnation === record.incarnation)
            assertNotTerminal({ admission: () => current.admission })
          const scope = sourceCryptoScope(entryReadsAttempt(reads), assertOpen)
          const handle = restrictCommitAuthoring(
            await scope.call(() => environment.restore(record)),
          )
          scope.assertLive()
          restoredLapsed = handle.ownLeafLapsed()
          return handle
        },
      },
      assertMutationSafety,
    )
    assertLoadCurrent()
    value.snapshot.condition = groupCondition(await reads.checkpoints(), value.key).condition
    observeHold(value.key, control)
    if (value.snapshot.condition === 'spent-set-corrupt') latch(value.key, 'spent-set-corrupt')
    if (admittedOwner !== undefined && value.key.incarnation !== admittedOwner.key.incarnation)
      throw new DisplacedGroupHandleError('Registry access belongs to a retired incarnation')
    const sourceBinding = await admitOwnedSource(
      registrySourceExecutor(registry).executor,
      value.key,
      reads,
    )
    setReceiveBase(slot.live, value.record)
    if (
      slot.owner === null ||
      slot.owner.key.incarnation !== value.key.incarnation ||
      slot.owner.sourceBinding.generation !== sourceBinding.generation
    ) {
      slot.owner?.maintenance?.cancel(
        new DisplacedGroupHandleError('Source binding is superseded'),
        true,
      )
      slot.live.cancellation = new AbortController()
      // Host registrations survive cache invalidation, but never cross incarnations.
      if (slot.hooks?.key.incarnation !== value.key.incarnation)
        slot.hooks = { key: { ...value.key }, callbacks: new Set() }
      const owner: RegistryOwner = {
        sourceBinding,
        key: { ...value.key },
        value,
        acceptedTrust: value.trust,
        cacheValid: true,
        snapshot: value.snapshot,
        admission: admissionFor(value, control),
        runtime: createRegistryRuntime(),
        hooks: slot.hooks.callbacks,
        access: null,
        expected: new Map(),
        maintenance: null,
      }
      const access = createRegistryAccess({
        owner,
        source: registrySourceExecutor(registry),
        initialControl: control,
        initialEligibility: eligibilityOf(
          decodedState(value.record.state),
          restoredLapsed ?? false,
        ),
        live: slot.live,
        dropOwner: () => {
          if (slot.owner === owner) invalidate(slot)
        },
        waitForMaintenanceGate: (signal) => registryMaintenanceGates.get(registry)?.(signal),
        capability,
        binding: registryBinding,
        environment: { ...environment, withPrivateRestore: privateRestoreBoundary(owner) },
        restoreCandidate: (bytes) => restoreRegistryCandidate(bytes, environment.recovery),
        resolve: (mutationID) => persistence.groups.resolve(groupID, mutationID),
        load: (reads, assertMutationSafety) =>
          load(reads, groupID, slot, slot.generation, owner, assertMutationSafety),
        publish: () => publish(slot, owner),
        admissionChanged: () =>
          notifyAdmission(
            slot,
            owner.key,
            committedNext(owner.maintenance?.committedRecord ?? value.record),
          ),
        safetyHeld: () =>
          held(owner.key) ??
          (owner.admission.admissible
            ? null
            : owner.admission.reason === 'spent-set-corrupt' ||
                owner.admission.reason === 'fork-halted' ||
                owner.admission.reason === 'recovery-unavailable'
              ? owner.admission.reason
              : null),
        diagnoseFailure,
        assertCurrent: () => {
          if (slot.owner !== owner)
            throw new DisplacedGroupHandleError('Registry owner is no longer current')
        },
        assertAvailable: () => {
          assertOpen()
          if (slot.owner !== owner)
            throw new DisplacedGroupHandleError('Registry owner is no longer current')
          retirement.assertAvailable(groupID)
        },
        invalidate: (displaced) => {
          if (slot.owner !== owner) return
          invalidateAccess(slot, displaced)
        },
      })
      owner.access = {
        keyRetention: access.keyRetention,
        createInvite: access.createInvite,
        get key() {
          return access.key
        },
        get runtime() {
          return access.runtime
        },
        epoch: access.epoch,
        stateVersion: access.stateVersion,
        admission() {
          const admission = access.admission()
          const reason = held(owner.key)
          return reason === null ? admission : { epoch: admission.epoch, admissible: false, reason }
        },
        seal: access.seal,
        assertPublicationEntry: access.assertPublicationEntry,
        preparePublication: access.preparePublication,
        publicationSnapshot: access.publicationSnapshot,
        receive: access.receive,
        onRotationRequired: access.onRotationRequired,
        onAdmissionChanged: access.onAdmissionChanged,
        openBatch: access.openBatch,
        pending: access.pending,
        read: access.read,
        readControl: access.readControl,
        adopt: access.adopt,
        onRetire: access.onRetire,
      }
      bindDurableClock(groupDurableVersion(capability, groupID), owner.access)
      bindDurableClock(groupDurableVersion(capability, groupID), owner.access.pending)
      copyControlCommands(access, owner.access)
      const batch = registryStreamingOpen(access)
      if (batch !== undefined) bindRegistryStreamingOpen(owner.access, batch)
      const controlBatch = registryControlBatch(access)
      if (controlBatch !== undefined) bindRegistryControlBatch(owner.access, controlBatch)
      const live = registryLiveSend.get(access)
      if (live === undefined) throw new Error('Missing live sender')
      registryLiveSend.set(owner.access, live)
      registryReceiveSlots.set(owner.access, slot.live)
      leaseReaders.set(owner.access, live.snapshot)
      slot.owner = owner
    } else {
      slot.owner.value = value
      slot.owner.acceptedTrust = value.trust
      slot.owner.cacheValid = true
      slot.owner.snapshot = value.snapshot
      slot.owner.admission = admissionFor(value, control)
      if (restoredLapsed !== undefined) {
        const state = decodeClientState(value.record.state)
        if (state !== undefined)
          await slot.owner.maintenance?.refreshed(
            value.record,
            eligibilityOf(state, restoredLapsed),
            control,
          )
      }
      slot.owner.maintenance?.changed()
    }
    const handoff = slot.pendingHandoff
    slot.pendingHandoff = null
    if (handoff !== null)
      await slot.owner?.maintenance?.handoff(
        handoff,
        sourceCryptoScope(entryReadsAttempt(reads), assertLoadCurrent),
      )
    slot.owner?.maintenance?.schedule()
    return value
  }
  async function deleteGroup(requestedKey: GroupKey): Promise<void> {
    const key = { ...requestedKey }
    await retireGroup(
      key,
      'Inactive deletion source',
      async (reads, closing) => {
        const previous = await reads.lifetime()
        if (previous === null) throw new DisplacedGroupHandleError('Inactive deletion source')
        const mutationID = crypto.randomUUID()
        const lifetime = {
          ...previous,
          activeIncarnation: null,
          revision: previous.revision + 1,
          mutationID,
        }
        return closing.freeze({
          source: key,
          reason: 'delete',
          prepared: { expected: previous, mutationID, value: { lifetime } },
          domain: await retirementDomain(reads, lifetime),
        })
      },
      async (stores, prepared, obligated) => {
        if (obligated) {
          const id = crypto.randomUUID()
          await stores.incarnation(key.incarnation).pending.recordGiveUp({
            id,
            exemption: {
              id,
              key,
              transition: prepared.lifetime.mutationID,
              scope: { kind: 'source', key },
              cause: 'delete',
              at: Date.now(),
            },
          })
        }
        await deleteIncarnations(stores, key, prepared.lifetime)
      },
    )
  }
  /** Drains source hooks and work, then runs one retiring transaction on a quiet source. */
  async function retireGroup<P, TResult>(
    requestedKey: GroupKey,
    inactive: string,
    prepare: (reads: EntryReads, closing: ClosingPreparation) => Promise<Prepared<P>>,
    work: (stores: GroupStores<TTx>, prepared: P, obligated: boolean) => Promise<TResult>,
    afterDrain?: () => Promise<void>,
  ): Promise<TResult> {
    assertOpen()
    const key = { ...requestedKey }
    assertLifecycleEntry(key)
    retirement.assertAvailable(key.groupID)
    await start()
    const slot = groupSlot(key.groupID)
    const obligated = retirement.obligatedProtocols(key)?.length !== 0
    let attempt = retirement.beginRetirement(key)
    let unknown = false
    let stopObservation = () => {}
    function settle(outcome: 'committed' | 'rolled-back'): void {
      attempt.settle(outcome)
      stopObservation()
    }
    try {
      for (let round = 0; round < 3; round++) {
        if (round !== 0) {
          // Re-beginning preserves terminal hooks once per drain round.
          attempt.settle('rolled-back')
          attempt = retirement.beginRetirement(key)
        }
        await attempt.drain()
        await retirement.drainOpened(key)
        await afterDrain?.()
        const activity = capability.activity(key.groupID)
        const generation = slot.generation
        const drainChanged = new DeleteDrainChanged()
        let mutationID: string | undefined
        try {
          // Project displacement first; listeners dispatch only after owner release.
          stopObservation = capability.observe(key.groupID, (observation) => {
            if (observation.mutationID === mutationID) settle('committed')
          })
          return await capability.run(
            { groupID: key.groupID, mutationID: null },
            async (reads, closing) => {
              const lifetime = await reads.lifetime()
              if (lifetime?.activeIncarnation !== key.incarnation)
                throw new DisplacedGroupHandleError(inactive)
              await assertRetirementDrained(reads)
              const prepared = await prepare(reads, closing)
              mutationID = prepared.mutationID
              return prepared
            },
            async (stores, prepared) => {
              const current = capability.activity(key.groupID, mutationID)
              if (
                slot.retirement?.attempt !== attempt ||
                slot.generation !== generation ||
                current.generation !== activity.generation ||
                current.pending !== 0
              )
                throw drainChanged
              stores.tx.onRollback(() => settle('rolled-back'))
              return await work(stores, prepared, obligated)
            },
          )
        } catch (error) {
          if (error === drainChanged || error instanceof RetirementWorkChangedError) {
            stopObservation()
            continue
          }
          unknown = error instanceof StorageOutcomeUnknownError
          throw error
        }
      }
      throw new GroupControlUnsettledError('Group work changed during three deletion drains')
    } finally {
      if (!unknown) settle('rolled-back')
    }
  }
  function dispose(): Promise<void> {
    try {
      assertStoredOpenedEntry(registryBinding)
    } catch (error) {
      return Promise.reject(error)
    }
    if (disposal !== null) return disposal
    closing = true
    lifecycleState.phase = 'disposed'
    disposeSwitches()
    finaliserStop.abort(new DisplacedGroupHandleError('Registry is disposed'))
    for (const slot of slots.values()) {
      slot.pendingHandoff = null
      slot.live.cancellation.abort(new DisplacedGroupHandleError('Registry is disposed'))
      slot.owner?.maintenance?.cancel(new DisplacedGroupHandleError('Registry is disposed'), true)
    }
    disposal = (async () => {
      try {
        // Adapter calls may use device roots. Drain them before acquiring any owner.
        await Promise.allSettled([
          cleanup.stop(),
          cleanupScheduling.stop(),
          ...(starting === null ? [] : [starting]),
          ...inflight,
        ])
        const results = await Promise.allSettled(
          [...slots].map(async ([groupID, slot]) => {
            const key = slot.hooks?.key ?? slot.owner?.key
            if (key === undefined) {
              await capability.read(groupID, async () => {})
              return
            }
            const attempt = slot.retirement?.attempt ?? retirement.beginRetirement(key)
            try {
              try {
                try {
                  await attempt.drain({ opened: false })
                } catch (error) {
                  await retirement.finish(attempt).catch(() => {})
                  throw error
                }
                await retirement.finish(attempt)
              } finally {
                // Even a rejecting hook may have submitted completion work.
                await capability.read(groupID, async () => {})
              }
            } finally {
              attempt.settle('rolled-back')
            }
          }),
        )
        try {
          results.push(...(await Promise.allSettled([...ledgers].map((ledger) => ledger.finish()))))
        } finally {
          // Retired hooks can enqueue completion work after the active owner's drain.
          results.push(
            ...(await Promise.allSettled(
              [...slots.keys()].map((groupID) => capability.read(groupID, async () => {})),
            )),
          )
        }
        const failures = [
          ...new Set(
            results.flatMap((result) => (result.status === 'rejected' ? [result.reason] : [])),
          ),
        ]
        if (failures.length === 1) throw failures[0]
        if (failures.length > 1) throw new AggregateError(failures, 'Registry disposal failed')
      } finally {
        releaseRegistryRetainedIngress(registry)
        disposed = true
        for (const unsubscribe of observers) unsubscribe()
        observers.clear()
        for (const value of latches.values()) value.dispose()
        for (const slot of slots.values()) {
          const previous = slot.owner
          invalidate(slot)
          slot.admissionListeners.clear()
          slot.hooks?.callbacks.clear()
          slot.hooks = null
          previous?.runtime.publish(null)
        }
        releaseRegistrySourceExecutor(registry)
        liveRegistries.delete(registryBinding)
      }
    })()
    return disposal
  }
  const seed = createRegistrySeed({
    device: persistence,
    packages,
    capability,
    retirement,
    environment,
    start,
    held,
  })
  const {
    switchIncarnation,
    dispose: disposeSwitches,
    configure: configureSwitch,
  } = createRegistrySwitch({
    persistence: persistence.groups,
    capability,
    retirement,
    cold: environment,
    recovery: environment.recovery,
    ownerDID: environment.ownerDID,
    // Issued switches remain tracked while disposal closes public admission.
    start,
    held,
    source: () => registrySourceExecutor(registry),
  })
  const registry: GroupHandleRegistry = {
    declareRestoredFromBackup,
    async sourceWire(key) {
      assertOpen()
      const source = registrySourceExecutor(registry)
      const binding = await source.control.admit(key, 'source')
      return issueSourceWireGate(source.executor, binding)
    },
    start,
    effectiveNext(key) {
      const owner = slots.get(key.groupID)?.owner
      return owner?.key.incarnation === key.incarnation
        ? (owner.maintenance?.effectiveNext() ?? null)
        : null
    },
    async seed(group, options) {
      assertOpen()
      assertLifecycleEntry(() => ({ groupID: group.groupID, incarnation: 1 }))
      const packageUse = options.packageUse === null ? null : { ...options.packageUse }
      if (
        packageUse !== null &&
        !packages.sources.some(
          (source) => source.sourceID === packageUse.sourceID && source.kind === packageUse.kind,
        )
      )
        throw new SeedAdmissionRefusedError({ reason: 'invalid-package-use' })
      try {
        const result = await track(seed(group, { ...options, packageUse }))
        groupSlot(result.key.groupID).pendingHandoff = closing ? null : result.reservation
        cleanup.kick()
        return result.key
      } catch (error) {
        await diagnoseFailure(error)
        throw error
      }
    },
    async switchIncarnation(candidate, options) {
      assertOpen()
      const result = await track(switchIncarnation(candidate, options))
      groupSlot(result.key.groupID).pendingHandoff = closing ? null : result.reservation
      return result.key
    },
    delete(key) {
      return track(deleteGroup(key))
    },
    async prepareStoredOpened(input) {
      const key = { ...input }
      assertOpen()
      assertStoredOpenedEntry(registryBinding, key)
      return track(
        (async () => {
          await prepareStoredOpened(registryBinding, key)
          const records = await capability.read(key.groupID, (reads) =>
            reads.pendingFrames(key.incarnation),
          )
          return { remaining: records.length }
        })(),
      )
    },
    drainOpened(key) {
      try {
        assertStoredOpenedEntry(registryBinding, key)
      } catch (error) {
        return Promise.reject(error)
      }
      return track(drainOpened({ ...key }))
    },
    dispose,
    async recoverySource(groupID) {
      try {
        assertOpen()
        groupSlot(groupID)
      } catch (error) {
        return Promise.reject(error)
      }
      try {
        return await capability.read(groupID, (reads) => readRecoverySource(reads, groupID))
      } catch (error) {
        await diagnoseFailure(error)
        throw error
      }
    },
    async access(groupID) {
      assertOpen()
      retirement.assertAvailable(groupID)
      await start()
      await settleAppPublications(groupID)
      assertOpen()
      const slot = groupSlot(groupID)
      retirement.assertAvailable(groupID)
      if (slot.load !== null && slot.load.generation === slot.generation)
        return await slot.load.promise
      let generation = slot.generation
      let retries = 0
      const retirementGeneration = slot.retirementGeneration
      const previous = slot.owner
      let promise!: Promise<RegistryHandleAccess>
      promise = (async () => {
        try {
          for (;;) {
            try {
              retirement.assertGeneration(groupID, retirementGeneration)
              const source = registrySourceExecutor(registry)
              const lifetime = await persistence.groups.load(groupID)
              if (lifetime === null) throw new GroupUnavailableError({ reason: 'absent' })
              if (lifetime.activeIncarnation === null)
                throw new GroupUnavailableError({ reason: 'deleted' })
              const sourceBinding = await source.control.admit(
                { groupID, incarnation: lifetime.activeIncarnation },
                'source',
              )
              await source.executor.execute({
                binding: sourceBinding,
                command: 'source.load',
                input: undefined,
              })
              const access = slot.owner?.access
              if (access === null || access === undefined)
                throw new GroupUnavailableError({ reason: 'invalid' })
              if (slot.generation !== generation || slot.owner?.access !== access)
                throw new StaleRegistryGeneration(slot, generation)
              publish(slot, previous)
              assertOpen()
              retirement.assertGeneration(groupID, retirementGeneration)
              return access
            } catch (cause) {
              let error = cause
              await diagnoseFailure(error)
              const stale =
                error instanceof StaleRegistryGeneration
                  ? staleRegistryGenerations.get(error)
                  : undefined
              const superseded =
                (error instanceof DisplacedGroupHandleError && slot.generation !== generation) ||
                (stale?.slot === slot && stale.generation >= generation)
              retirement.assertGeneration(groupID, retirementGeneration)
              retirement.assertAvailable(groupID)
              if (superseded) {
                if (retries++ < REGISTRY_LOAD_RETRIES_MAX) {
                  // Re-enter Read: the active lifetime must permit loading before restoration retries.
                  generation = slot.generation
                  if (slot.load?.promise === promise) slot.load.generation = generation
                  continue
                }
                // Running out is a transient access failure, not corruption.
                error = new DisplacedGroupHandleError('Registry load superseded too often')
              }
              if (
                slot.generation === generation &&
                (error instanceof GroupUnavailableError ||
                  error instanceof DisplacedGroupHandleError)
              )
                invalidate(slot)
              publish(slot, previous)
              throw error
            }
          }
        } finally {
          if (slot.load?.promise === promise) slot.load = null
        }
      })()
      slot.load = { generation, promise }
      return await promise
    },
  }
  bindRegistrySafety(registry, {
    switchBlocked: readSwitchBlock,
    onSwitchBlocked(key, sink) {
      let listeners = switchBlockListeners.get(key.groupID)
      if (listeners === undefined) {
        listeners = new Set()
        switchBlockListeners.set(key.groupID, listeners)
      }
      listeners.add(sink)
      return () => listeners.delete(sink)
    },
    binding: registryBinding,
    entry: capability,
    settleAppPublications,
    latch,
    held,
    persistTrustUnavailable,
    persistGroupCondition,
    reportHold,
    observeHold,
    prepareReportedHoldRelease(key, halt) {
      const release = safetyLatch(key).prepareRelease(halt)
      return () => {
        if (!disposed) release()
      }
    },
    retire: (key, prepare, work, afterDrain) =>
      track(retireGroup(key, 'Inactive retirement source', prepare, work, afterDrain)),
    safetyHold: held,
    onAdmissionChanged(key, listener) {
      assertOpen()
      const slot = groupSlot(key.groupID)
      let listeners = slot.admissionListeners.get(key.incarnation)
      if (listeners === undefined) {
        listeners = new Set()
        slot.admissionListeners.set(key.incarnation, listeners)
      }
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onSafetyChanged(key, sink) {
      assertOpen()
      groupSlot(key.groupID)
      return safetyLatch(key).subscribeChanged(sink)
    },
    onSafetyHold(key, sink) {
      assertOpen()
      groupSlot(key.groupID)
      return safetyLatch(key).subscribe(sink)
    },
    onRetire(requestedKey, hook) {
      assertOpen()
      const key = { ...requestedKey }
      retirement.assertAvailable(key.groupID)
      const slot = groupSlot(key.groupID)
      const current = slot.owner?.key ?? slot.hooks?.key
      if (current !== undefined && current.incarnation !== key.incarnation)
        throw new DisplacedGroupHandleError(
          'Retirement subscription belongs to another incarnation',
        )
      slot.hooks ??= { key, callbacks: new Set() }
      const hooks = slot.hooks.callbacks
      const registered = () => hook()
      hooks.add(registered)
      return () => {
        hooks.delete(registered)
      }
    },
  })
  bindRegistryCheckpoint({
    registry,
    entry: capability,
    identity: params.recovery.identity,
    crypto: publicCrypto,
    assertOpen,
    track,
  })
  bindRegistryRecoveryCoordinator({ registry, entry: capability, persistence: persistence.groups })
  bindRegistryRetirement(registry, retirement)
  bindRegistryOpenedContext(registry, params.openedDeliveryContext)
  registryHandoffReaders.set(registry, (groupID) => slots.get(groupID)?.pendingHandoff != null)
  const onFailure = () => {
    finaliserStop.abort(capability.failureSignal?.reason)
    for (const slot of slots.values()) {
      slot.pendingHandoff = null
      slot.live.base = null
      slot.live.cancellation.abort(capability.failureSignal?.reason)
      slot.owner?.maintenance?.cancel(capability.failureSignal?.reason, true)
    }
  }
  capability.failureSignal?.addEventListener('abort', onFailure, { once: true })
  observers.add(() => capability.failureSignal?.removeEventListener('abort', onFailure))
  bindRegistrySourceExecutor(
    registry,
    createSourceExecutor({
      persistence,
      entry: capability,
      environment: environment.recovery,
      beforeQuiesceRefusal: (key) => retirement.assertAvailable(key.groupID),
      lifecycle,
    }),
  )
  seed.configure(registrySourceExecutor(registry).executor)
  configureSwitch(registrySourceExecutor(registry).executor)
  configureRegistryRecoveryCommands(registry)
  registerSourceLoader(binding, async (key, reads) => {
    const slot = groupSlot(key.groupID)
    retirement.assertAvailable(key.groupID)
    await load(reads, key.groupID, slot, slot.generation)
  })
  liveRegistries.set(binding, registry)
  return registry
}
