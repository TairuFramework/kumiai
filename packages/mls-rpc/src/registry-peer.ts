import type {
  AppDrainNotice,
  AppDrainSkipParams,
  CapturedRecapture,
  CapturedRejoinRecord,
  CheckpointService,
  ConfirmedRecoveryHandoff,
  ControlStore,
  EvictionReport,
  GroupMLS,
  GroupPeer,
  GroupProtocolDefinition,
  HandlerCompletion,
  InternalOperations,
  ManualRecoveryRecord,
  NotMemberEvidence,
  PendingAppDrain,
  ReceiveLaneEnded,
  RecoveryCompletion,
  RecoveryContinuation,
  RecoveryContinuationPort,
  RecoveryEvent,
  RecoveryReconciliation,
  ResyncProof,
  RetainedIngress,
  SourceWireGate,
} from '@kumiai/rpc'
import {
  AppDrainSourceUnreadableError,
  appDrainObligatedProtocols,
  applyResolved,
  assertOpenedDeliveryEntry,
  bindDurableClock,
  controlSafetyHeld,
  EvictionRefused,
  giveUpAppDrain,
  isHardControlHold,
  type OpenedDeliveryContext,
  PeerRemovedError,
  RecoveryTargetBehindError,
  removalLifecycle,
  sourceDrainAdmission,
} from '@kumiai/rpc'
import { defer, getRetryDelay, sleep, toPromise } from '@sozai/async'
import { getReporter } from '@sozai/log'

import { createAutoRotationScheduler } from './auto-rotation.js'
import { createRegistryCheckpointService } from './checkpoint.js'
import { observeSourceClosure } from './closing-preparation.js'
import { groupDurableVersion } from './durable-clock.js'
import { handlerCompletionForEntry } from './handler-completion.js'
import {
  type ManualRecoveryStore,
  manualRecoveryAttempt,
  resumableManualRecovery,
} from './manual-recovery.js'
import { copyStoredValue, sameStoredValue } from './memory-incarnation-stores.js'
import type { RecoveryRouting } from './mls.js'
import { registryOpenedDeliveryContext, registryRetainedIngress } from './opened-delivery.js'
import {
  GroupStateConflictError,
  GroupUnavailableError,
  RegistryResyncRefusedError,
  RegistryRetireHookError,
  RegistrySourceMovedError,
  SpentSetCorruptError,
} from './persistence-errors.js'
import type { GroupKey, GroupTransaction } from './persistence-types.js'
import { RecoveryCandidateError, reconcileRecoveryCapture } from './recovery.js'
import { recoveryCompletionContexts } from './recovery-completion-context.js'
import { validateCapturedRecoveryRecord } from './recovery-record.js'
import { releaseRecoveryRequest } from './recovery-request-keys.js'
import {
  type AdmissionExecution,
  setAdmissionExecution,
} from './registry/admission-configuration.js'
import { readDrainSource } from './registry/drain-source.js'
import {
  bindRegistryManualRunner,
  registryRecoveryCoordinator,
} from './registry/recovery-coordinator.js'
import { registryRetirement } from './registry/retirement.js'
import {
  type RegistrySwitchBlock,
  RetainedTrustUnavailableError,
  readRetainedTrust,
  registrySafety,
} from './registry/safety.js'
import { registrySourceExecutor } from './registry/source-executor.js'
import { automaticRegistrySwitches, recoveryCandidateStaged } from './registry/switch.js'
import { createRecoverySwitchFactory, toRegistrySwitchWrite } from './registry/switch-write.js'
import type { GroupHandleRegistry, RegistryRecoverySource } from './registry/types.js'
import type { RecoveryEnvironment } from './registry/validation.js'
import { registryPeerAppDrainGiveUp, registryPeerExpectedClosure } from './registry-peer-build.js'
import type { RecoveryTarget } from './safety.js'
import {
  createNotMemberHandler,
  flushConditionEvents,
  groupCondition,
} from './safety-conditions.js'

class AcceptedRecoveryOriginMovedError extends GroupStateConflictError {}

type Peer = GroupPeer<Record<string, GroupProtocolDefinition>>
type RotationProducer = InternalOperations & { stop(): void }
type BuildToken = {
  ended?: ReceiveLaneEnded
  retired?: true
  expectedClosure: { transition: string } | null
}
export type RecoveryPendingReason =
  | 'no-reply'
  | 'no-eligible-responder'
  | 'target-behind'
  | 'target-unresolved'
export type RegistryPeerOptions<TTx extends GroupTransaction = GroupTransaction> = {
  sourceWire: SourceWireGate
  onSourceRevoked(error: Error): void
  onReceiveEnded: (ended: ReceiveLaneEnded) => void
  completion: HandlerCompletion<TTx>
  retainedIngress: RetainedIngress
  openedDeliveryContext?: OpenedDeliveryContext
  internalOperations?: InternalOperations
  hub?: RecoveryTarget['hub']
  control?: ControlStore
  manualRecovery?: { authorisationID: string; source: GroupKey }
  recoveryTarget?: RecoveryRouting

  onNotMember?: (params: {
    evidence: Uint8Array
    requestID: string
    requestKey: Uint8Array
  }) => Promise<void>
  onRecovery?: (event: RecoveryEvent) => void | Promise<void>
  checkpoints: CheckpointService
  mls: GroupMLS
  coldSource?: { confirmed: CapturedRejoinRecord }
  suspendControl?: true
  recoveryOnly: boolean
  target: RecoveryRouting
  onConfirmedRecovery(handoff: ConfirmedRecoveryHandoff): void
  settleAcceptedRecovery?: RegistryPeerParams<TTx>['settleAcceptedRecovery']
  reconcileConfirmedRecovery?: string
  reconcileAcceptedRecovery?: (
    record: CapturedRejoinRecord,
    reply: CapturedRecapture,
  ) => Promise<RecoveryReconciliation>
  continuation: RecoveryContinuation | null
  recoveryCompletion?: RecoveryCompletion | null
}
export type RegistryPeerStatus =
  | PendingAppDrain
  | { kind: 'source-revoked'; error: Error }
  | { kind: 'receive-ended'; error?: unknown }
  | { kind: 'starting' | 'running' | 'switching' | 'disposed' }
  | {
      kind: 'switch-blocked'
      key: GroupKey
      reason: 'opened-records' | 'publication-settlement'
      pending: number
    }
  | { kind: 'pending'; reason?: RecoveryPendingReason; authorisationID?: string }
  | { kind: 'spent-set-corrupt'; eventID: string }
  | {
      kind: 'not-member'
      eventID: string
      evidence: NotMemberEvidence
      retrying: true
      pendingReason?: RecoveryPendingReason
      authorisationID?: string
    }
  | { kind: 'failed'; error: unknown }
export type RegistryPeer = {
  runManualRecovery(record: ManualRecoveryRecord): Promise<GroupKey>
  peer(): Peer | null
  installedKey(): GroupKey
  status(): RegistryPeerStatus
  appDrain(): PendingAppDrain | null
  skipAppDrain(params?: AppDrainSkipParams): Promise<void>
  listAppDrainNotices(): Promise<Array<AppDrainNotice>>
  ackAppDrainNotice(id: string): Promise<void>
  ready: Promise<void>
  dispose(): void
  drained(): Promise<void>
}
export type RegistryPeerParams<TTx extends GroupTransaction = GroupTransaction> = {
  openedDeliveryContext?: OpenedDeliveryContext
  resolveTarget?: (targetID: string) => Promise<RecoveryTarget>
  registry: GroupHandleRegistry
  key: GroupKey
  recovery: RecoveryEnvironment
  target: RecoveryRouting
  continuation: RecoveryContinuationPort
  onRecovery?: (event: RecoveryEvent) => void | Promise<void>
  onReceiveEnded?: (ended: ReceiveLaneEnded) => void
  settleAcceptedRecovery?: (
    record: CapturedRejoinRecord,
    epoch: number,
    leafDigest: string,
    recoveryEpochFloor: number | null,
  ) => Promise<void>
  createMLS(
    key: GroupKey,
    onConfirmedRecovery: (handoff: ConfirmedRecoveryHandoff) => void,
    options: {
      target: RecoveryRouting
      manualRecovery?: { authorisationID: string; source: GroupKey }
    },
  ): GroupMLS | Promise<GroupMLS>
  createPeer(key: GroupKey, options: RegistryPeerOptions<TTx>): Promise<Peer>
}

function statusAfterWrite(
  current: RegistryPeerStatus,
  next: RegistryPeerStatus,
  installedBuild = false,
  manualInstallation = false,
): RegistryPeerStatus {
  if (current.kind === 'disposed') return current
  if (next.kind === 'disposed') return next
  if (
    (current.kind === 'failed' && !manualInstallation) ||
    current.kind === 'source-revoked' ||
    (current.kind === 'receive-ended' && !installedBuild)
  )
    return current
  return next
}

function statusWithPrecedence(
  current: RegistryPeerStatus,
  next: RegistryPeerStatus,
): RegistryPeerStatus {
  if (statusAfterWrite(current, next) === current) return current
  const rank: Record<RegistryPeerStatus['kind'], number> = {
    disposed: 9,
    failed: 8,
    'source-revoked': 8,
    'receive-ended': 8,
    'spent-set-corrupt': 7,
    'switch-blocked': 6,
    switching: 5,
    'not-member': 4,
    pending: 3,
    'pending-app-drain': 2,
    running: 1,
    starting: 0,
  }
  return rank[current.kind] > rank[next.kind] ? current : next
}

export async function createRegistryPeer<TTx extends GroupTransaction = GroupTransaction>(
  params: RegistryPeerParams<TTx>,
): Promise<RegistryPeer> {
  const { registry } = params
  const openedDeliveryContext =
    params.openedDeliveryContext ?? registryOpenedDeliveryContext(registry)
  const registered = registrySafety<TTx>(registry)
  if (registered === null) throw new TypeError('Registry peer requires a registered registry')
  const capability = registered
  const coordinator = registryRecoveryCoordinator(registry)
  const reportPlaintextRelease = getReporter(['kumiai', 'mls-rpc'], '@kumiai/mls-rpc')
  let target = { ...params.target }
  let manual: ManualRecoveryRecord | null = null
  let selectedTarget: RecoveryTarget | null = null
  let manualStore: ManualRecoveryStore | null = null
  let preparingManual = false
  let manualCompletion: {
    id: string
    promise: Promise<GroupKey>
    resolve(key: GroupKey): void
    reject(error: unknown): void
  } | null = null
  async function discoverManual(): Promise<void> {
    if (manual !== null) return
    // A successor choice is the app's to resume; it also retires any pending resync.
    manual = await capability.entry.read(key.groupID, async (reads) =>
      resumableManualRecovery(await reads.checkpoints(), key),
    )
    if (manual !== null) manualStore = coordinator.manualStore(manual.source, params.resolveTarget)
  }
  const manualID = () => manual?.id

  let key = { ...params.key }
  let current: Peer | null = null
  let stoppedAppDrain: PendingAppDrain | null = null
  let disposed = false
  let worker: Promise<void> | null = null
  let creating: Promise<Peer> | null = null
  let buildToken: BuildToken | null = null
  let activeBuild: BuildToken | null = null
  const stopExpectedClosure = observeSourceClosure(
    capability.binding,
    (source, reason, transition) => {
      if (disposed || buildToken === null || !sameStoredValue(source, key)) return
      if (reason instanceof PeerRemovedError) buildToken.expectedClosure = { transition }
      if (!(reason instanceof PeerRemovedError)) {
        if (buildToken.retired !== true) {
          buildToken.retired = true
          retirementGeneration++
        }
        // Confirmed switches own their after-release ledger. Other closing authorities
        // retain the saved-plaintext settlement path.
        if (buildToken.expectedClosure !== null) return
      }
      const retiring = current === null ? creating : Promise.resolve(current)
      return (_committed: boolean) => {
        if (retiring !== null)
          void track(retiring.then((peer) => peer.drainOpened())).catch((error: unknown) => {
            reportPlaintextRelease('Source plaintext release failed', error)
          })
      }
    },
    { beforeRevocation: true },
  )
  let retirementGeneration = 0
  let manualGeneration = 0
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  let unregister = () => {}
  const peers = new Set<Peer>()
  const peerBuildTokens = new Map<Peer, BuildToken>()
  const schedulers = new Map<Peer, RotationProducer>()
  let startingScheduler: RotationProducer | null = null
  const pending = new Set<Promise<unknown>>()
  let reconcileConfirmedRecovery: string | undefined
  const settleAcceptedRecovery =
    params.settleAcceptedRecovery ??
    (async (
      record: CapturedRejoinRecord,
      epoch: number,
      leafDigest: string,
      recoveryEpochFloor: number | null,
    ) => {
      const sourceKey = record.source.key
      if (record.trigger === 'manual' && record.authorisationID !== null) {
        const store = coordinator
          .manualStore(record.source.key)
          .manualRecoveryControl(record.authorisationID)
        await applyResolved(
          store,
          {
            deleteRejoin: true,
            recoveryEpochFloor,
            putSettledRejoins: [
              {
                kind: 'accepted-unadoptable',
                id: record.id,
                digest: record.digest,
                payloadDigest: record.payloadDigest,
                epochAfter: record.epochAfter,
                acceptedEpoch: epoch,
                leafDigest,
                origin: { sourceKey, target: record.target, searchFrom: record.searchFrom },
                ledgerBefore: record.ledgerBefore,
              },
            ],
          },
          crypto.randomUUID(),
        )
        return
      }
      const store: ControlStore = {
        key: sourceKey,
        load: () =>
          capability.entry.read(sourceKey.groupID, (reads) => reads.control(sourceKey.incarnation)),
        lastMutation: () =>
          capability.entry.read(sourceKey.groupID, (reads) =>
            reads.controlMutation(sourceKey.incarnation),
          ),
        apply: (changes, mutationID) =>
          capability.entry.run(
            { groupID: sourceKey.groupID, mutationID },
            async (reads) => {
              const snapshot = await reads.control(sourceKey.incarnation)
              if (
                !sameStoredValue(snapshot.rejoin, record) ||
                controlSafetyHeld(snapshot) !== null ||
                isHardControlHold(snapshot.controlHold)
              )
                throw new GroupStateConflictError('Accepted recovery moved before settlement')
              return { expected: await reads.lifetime(), value: null }
            },
            async (stores) => {
              const control = stores.incarnation(sourceKey.incarnation).control
              const snapshot = await control.load()
              if (
                !sameStoredValue(snapshot.rejoin, record) ||
                controlSafetyHeld(snapshot) !== null ||
                isHardControlHold(snapshot.controlHold)
              )
                throw new GroupStateConflictError('Accepted recovery moved before settlement')
              const settled = changes
              if (snapshot.forkRecoveryAttempt?.id === record.id)
                recoveryCompletionContexts.set(stores.tx, {
                  key: sourceKey,
                  changes: settled,
                  forkRecovery: { attempt: null },
                })
              try {
                await control.apply(settled, mutationID)
              } finally {
                recoveryCompletionContexts.delete(stores.tx)
              }
            },
          ),
      }
      await applyResolved(
        store,
        {
          deleteRejoin: true,
          recoveryEpochFloor,
          putSettledRejoins: [
            {
              kind: 'accepted-unadoptable',
              id: record.id,
              digest: record.digest,
              payloadDigest: record.payloadDigest,
              epochAfter: record.epochAfter,
              acceptedEpoch: epoch,
              leafDigest,
              origin: { sourceKey, target: record.target, searchFrom: record.searchFrom },
              ledgerBefore: record.ledgerBefore,
            },
          ],
        },
        crypto.randomUUID(),
      )
      const source = registrySourceExecutor(registry)
      // The durable deletion already retired its key. Disposal needs no new source admission.
      releaseRecoveryRequest(source.executor, record.source.key, record.requestKey)
      record.requestKey.fill(0)
      record.candidate.fill(0)
    })
  let conditionStatus: Extract<
    RegistryPeerStatus,
    { kind: 'spent-set-corrupt' | 'not-member' }
  > | null = null
  let status: RegistryPeerStatus = { kind: 'starting' }
  let revokedError: Error | undefined
  let failure: { error: unknown } | null = null
  let switchBlock: RegistrySwitchBlock | null = null
  const stopSwitchBlock = capability.onSwitchBlocked(key, (block) => {
    if (disposed || status.kind === 'failed' || status.kind === 'source-revoked') return
    switchBlock = copyStoredValue(block)
  })
  let conditionTimer: ReturnType<typeof setTimeout> | undefined
  let pendingReason: RecoveryPendingReason | undefined
  async function refreshCondition(): Promise<void> {
    const { observed, deadlines, hardHeld } = await capability.entry.read(
      key.groupID,
      async (reads) => {
        const records = await reads.checkpoints()
        const control = await reads.control(key.incarnation)
        return {
          observed: groupCondition(records, key),
          hardHeld:
            control.forkHalt !== null ||
            isHardControlHold(control.controlHold) ||
            capability.held(key) === 'fork-halted',
          deadlines: records.flatMap((row) =>
            row.kind === 'condition' &&
            row.key.incarnation === key.incarnation &&
            row.notification?.emitted === false
              ? [row.notification.emitAt]
              : [],
          ),
        }
      },
    )
    if (disposed || status.kind === 'failed' || status.kind === 'source-revoked') return
    if (conditionTimer !== undefined) clearTimeout(conditionTimer)
    conditionTimer = undefined
    if (deadlines.length > 0)
      conditionTimer = setTimeout(
        () => {
          conditionTimer = undefined
          void track(
            flushConditionEvents(registry, key, () => !disposed).then(refreshCondition),
          ).catch(() => {
            if (!disposed)
              conditionTimer = setTimeout(() => {
                void track(refreshCondition()).catch(() => {})
              }, 30000)
          })
        },
        Math.max(0, Math.min(2147483647, Math.min(...deadlines) - Date.now())),
      )
    if (!hardHeld && observed.condition === 'spent-set-corrupt' && observed.eventID !== undefined) {
      conditionStatus = { kind: 'spent-set-corrupt', eventID: observed.eventID }
      return
    }
    if (
      observed.condition === 'not-member' &&
      observed.evidence !== null &&
      observed.eventID !== undefined
    )
      conditionStatus = {
        kind: 'not-member',
        eventID: observed.eventID,
        evidence: observed.evidence,
        retrying: true,
        ...(pendingReason === undefined ? {} : { pendingReason }),
        ...(manual === null ? {} : { authorisationID: manual.id }),
      }
    else conditionStatus = null
  }
  function onRecovery(event: RecoveryEvent): void | Promise<void> {
    if (manual !== null && event.phase === 'failed' && event.reason === 'refused')
      manualCompletion?.reject(new RegistryResyncRefusedError({ reason: 'unaccepted' }))
    if (event.phase === 'failed' && event.pendingReason !== undefined) {
      pendingReason = event.pendingReason
      if (conditionStatus?.kind === 'not-member')
        conditionStatus = { ...conditionStatus, pendingReason }
      if (!disposed && status.kind !== 'failed' && status.kind !== 'source-revoked')
        status = statusAfterWrite(status, {
          kind: 'pending',
          reason: pendingReason,
          ...(manual === null ? {} : { authorisationID: manual.id }),
        })
    }
    return params.onRecovery?.(event)
  }
  const unobserve = capability.entry.observe(
    key.groupID,
    () => {},
    () => {
      if (!disposed) {
        for (const wake of switchDrainWaiters) wake()
        void track(refreshCondition()).catch(() => {})
      }
    },
  )
  let recoveryAttempt: Pick<CapturedRejoinRecord, 'id' | 'trigger'> | undefined
  async function diagnoseSpentSet(): Promise<void> {
    try {
      await capability.entry.read(key.groupID, async (reads) => {
        const lifetime = await reads.lifetime()
        if (lifetime?.activeIncarnation === key.incarnation) await readRetainedTrust(reads, key)
      })
    } catch (error) {
      // Other trust failures keep their existing startup diagnosis.
      if (error instanceof SpentSetCorruptError) throw error
    }
  }
  async function persistSpentCondition(error: SpentSetCorruptError): Promise<void> {
    try {
      await capability.persistGroupCondition(key, 'spent-set-corrupt', null)
    } catch (failure) {
      if (failure instanceof GroupUnavailableError && failure.reason === 'invalid') throw failure
      // A failed diagnostic write leaves the corruption, not the storage fault, as the cause.
      throw error
    }
  }
  function fail(error: unknown, record = recoveryAttempt): void {
    // Disposal replaces the status, but a revocation echo remains a closure signal.
    if (revokedError !== undefined && error === revokedError) return
    // Manual selection already owns recovery; the superseded worker's failure is diagnostic only.
    if (!preparingManual) failure ??= { error }
    if (disposed || status.kind === 'failed') return
    if (!preparingManual) {
      status = statusAfterWrite(status, { kind: 'failed', error })
    }
    if (current !== null) void track(stopPeer(current)).catch(() => {})
    if (!preparingManual) manualCompletion?.reject(error)
    if (!disposed && record !== undefined) {
      const event: RecoveryEvent = {
        groupID: target.topicID,
        attemptID: record.id,
        trigger: record.trigger === 'automatic' ? 'automatic' : 'consumer',
        phase: 'failed',
        reason: 'error',
        error,
      }
      void toPromise(() => params.onRecovery?.(event)).catch(() => {})
    }
  }
  function track<T>(value: Promise<T>): Promise<T> {
    pending.add(value)
    void value.then(
      () => pending.delete(value),
      () => pending.delete(value),
    )
    return value
  }
  const peerStops = new WeakMap<Peer, Promise<void>>()
  function stopPeer(peer: Peer): Promise<void> {
    const previous = peerStops.get(peer)
    if (previous !== undefined) return previous
    const stopping = stopCapturedPeer(peer)
    peerStops.set(peer, stopping)
    void stopping.catch(() => {
      peerStops.delete(peer)
    })
    return stopping
  }
  async function stopCapturedPeer(peer: Peer): Promise<void> {
    if (current === peer) {
      const drain = peer.appDrain()
      stoppedAppDrain =
        drain === null
          ? null
          : {
              ...drain,
              key: { ...drain.key },
              evicted: [...drain.evicted],
              topics: drain.topics.map((topic) => ({ ...topic })),
              nextRetryAt: null,
            }
    }
    if (peerBuildTokens.get(peer) === buildToken) buildToken = null
    peerBuildTokens.delete(peer)
    schedulers.get(peer)?.stop()
    schedulers.delete(peer)
    const results = await Promise.allSettled([
      toPromise(() => peer.dispose()),
      toPromise(() => peer.drained()),
    ])
    if (current === peer) current = null
    peers.delete(peer)
    const failed = results.find((result) => result.status === 'rejected')
    if (failed?.status === 'rejected') {
      // Retain teardown health without stopping a newer peer installed during source cleanup.
      failure ??= { error: failed.reason }
      throw failed.reason
    }
  }
  function rotationProducer(requested: GroupKey, mls: GroupMLS): RotationProducer {
    let scheduler: ReturnType<typeof createAutoRotationScheduler> | null = null
    let binding: Parameters<InternalOperations['bind']>[0] | null = null
    let stopped = false
    let opening = false
    let retry = 250
    let timer: ReturnType<typeof setTimeout> | undefined
    function schedule(delay = 0): void {
      if (stopped || scheduler !== null || binding === null) return
      if (timer !== undefined) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = undefined
        void open()
      }, delay)
    }
    async function open(): Promise<void> {
      if (stopped || opening || scheduler !== null || binding === null) return
      const admission = mls.sendAdmission()
      if (admission.admissible || admission.reason !== 'rotation-required') return
      opening = true
      try {
        // Cold access can reserve a lease. Recovery coordination must not warm it speculatively.
        const access = await registry.access(requested.groupID)
        if (stopped) return
        scheduler = createAutoRotationScheduler({ access })
        scheduler.bind(binding)
      } catch {
        schedule(retry)
        retry = getRetryDelay(
          {
            maxAttempts: 1,
            backoff: { initialMs: retry, multiplier: 2, maxMs: 15_000, jitter: false },
          },
          2,
        )
      } finally {
        opening = false
      }
    }
    const unsubscribe = capability.onAdmissionChanged(requested, () => schedule())
    return {
      bind(value) {
        binding = value
        schedule()
      },
      onOutcome(outcome) {
        if (scheduler !== null) return scheduler.onOutcome(outcome)
        schedule()
      },
      stop() {
        stopped = true
        if (timer !== undefined) clearTimeout(timer)
        unsubscribe()
        scheduler?.stop()
      },
    }
  }
  function retire(requested: GroupKey, token: BuildToken, source: Promise<Peer | null>): void {
    unregister()
    let attached: Peer | null = null
    const captured = source.then((peer) => {
      attached = peer
      return {
        dispose: async () => {
          if (peer !== null) await stopPeer(peer)
        },
      }
    })
    void captured.catch(() => {})
    unregister = registryRetirement(registry).capture(requested, {
      buildToken: token,
      obligatedProtocols: () => (attached === null ? null : appDrainObligatedProtocols(attached)),
      stopOpening: () => {
        if (token.retired !== true) {
          token.retired = true
          if (activeBuild === token) retirementGeneration++
        }
        if (buildToken === token) buildToken = null
      },
      peer: captured,
      close(transition) {
        token.expectedClosure = { transition }
        if (token.retired !== true) {
          token.retired = true
          if (activeBuild === token) retirementGeneration++
        }
      },
    })
  }
  async function start(
    requested: GroupKey,
    manualInstallation = false,
    coldSource?: RegistryPeerOptions<TTx>['coldSource'],
  ): Promise<void> {
    if (disposed) return
    const source = await registry.recoverySource(requested.groupID)
    if (!sameStoredValue(source.key, requested))
      throw new GroupStateConflictError('Peer incarnation moved')
    const control = await capability.entry.read(requested.groupID, (reads) =>
      reads.control(requested.incarnation),
    )
    const held = capability.held(requested) ?? controlSafetyHeld(control)
    const manualSource = manual !== null && sameStoredValue(manual.source, requested)
    if (!manualSource && (held !== null || isHardControlHold(control.controlHold)))
      throw new GroupUnavailableError({
        reason: held === 'recovery-unavailable' ? held : 'invalid',
      })
    const generation = retirementGeneration
    const token: BuildToken = { expectedClosure: null }
    activeBuild = token
    const sourceBuild = defer<Peer | null>()
    void sourceBuild.promise.catch(() => {})
    retire(requested, token, sourceBuild.promise)
    const authority =
      manualSource && manual !== null
        ? { authorisationID: manual.id, source: { ...manual.source } }
        : undefined
    let mls: GroupMLS | undefined
    let peer: Peer | undefined
    let installed = false
    try {
      if (coldSource !== undefined) {
        const saved = await capability.entry.read(requested.groupID, (reads) =>
          reads.control(requested.incarnation),
        )
        if (
          coldSource.confirmed.stage !== 'confirmed' ||
          !sameStoredValue(coldSource.confirmed.source.key, requested) ||
          !sameStoredValue(saved.rejoin, coldSource.confirmed)
        )
          throw new GroupStateConflictError('Cold source confirmation moved')
      }
      mls = await params.createMLS({ ...requested }, onConfirmedRecovery, {
        target: { ...target },
        ...(authority === undefined ? {} : { manualRecovery: authority }),
      })
      if (disposed || generation !== retirementGeneration) return
      const continuation = await params.continuation.loadRecoveryContinuation(requested)
      if (disposed || generation !== retirementGeneration) return
      const admission = mls.sendAdmission()
      if (coldSource !== undefined) {
        const saved = await capability.entry.read(requested.groupID, (reads) =>
          reads.control(requested.incarnation),
        )
        if (
          coldSource.confirmed.stage !== 'confirmed' ||
          !sameStoredValue(coldSource.confirmed.source.key, requested) ||
          !sameStoredValue(saved.rejoin, coldSource.confirmed)
        )
          throw new GroupStateConflictError('Cold source confirmation moved')
      }
      const recoveryOnly =
        coldSource === undefined &&
        (manualSource ||
          control.rejoin !== null ||
          control.forkRecoveryAttempt != null ||
          (!admission.admissible && admission.reason !== 'rotation-required'))
      if (!recoveryOnly && coldSource === undefined)
        startingScheduler = rotationProducer(requested, mls)
      if (disposed || generation !== retirementGeneration) return
      const sourceWire = await registry.sourceWire(requested)
      if (disposed || generation !== retirementGeneration) return
      buildToken = token
      const options: RegistryPeerOptions<TTx> = {
        mls,
        sourceWire,
        onSourceRevoked(error) {
          if (disposed || buildToken !== token) return
          revokedError = error
          // Completion survives closure; teardown would cancel the closing entry and its drain.
          status = statusAfterWrite(
            status,
            token.expectedClosure === null
              ? { kind: 'source-revoked', error }
              : { kind: 'switching' },
          )
          startingScheduler?.stop()
          for (const scheduler of schedulers.values()) scheduler.stop()
        },
        onReceiveEnded(ended) {
          if (disposed || buildToken !== token || token.ended !== undefined) return
          token.ended = { ...ended }
          status = statusAfterWrite(status, { kind: 'receive-ended', ...token.ended })
          try {
            params.onReceiveEnded?.(ended)
          } catch {
            // Host diagnostics cannot interrupt the lane's terminal notice.
          }
        },
        completion: handlerCompletionForEntry({
          capability: capability.entry,
          binding: capability.binding,
          key: requested,
        }),
        openedDeliveryContext,
        retainedIngress: registryRetainedIngress(registry, requested),
        internalOperations: startingScheduler ?? undefined,
        ...(authority === undefined
          ? {}
          : {
              manualRecovery: authority,
              control: manualStore?.manualRecoveryControl(authority.authorisationID),
            }),
        ...(selectedTarget === null
          ? {}
          : { hub: selectedTarget.hub, recoveryTarget: { ...target } }),
        checkpoints: createRegistryCheckpointService(registry, requested),
        recoveryOnly,
        ...(coldSource === undefined ? {} : { coldSource, suspendControl: true as const }),
        target: { ...target },
        onConfirmedRecovery,
        onRecovery,
        onNotMember: async (input) => {
          await track(
            createNotMemberHandler({
              registry,
              key: requested,
              recovery: params.recovery,
              current: () =>
                !disposed && generation === retirementGeneration && sameStoredValue(key, requested),
            })(input),
          )
          await refreshCondition()
        },
        settleAcceptedRecovery,
        reconcileAcceptedRecovery: async (record, reply) => {
          const saved = await coordinator.readRecoveryRecord(manual?.source ?? key, manualID())
          if (
            reconcileConfirmedRecovery !== record.id ||
            record.stage !== 'confirmed' ||
            !sameStoredValue(saved, record)
          )
            throw new GroupStateConflictError('Accepted recovery changed before recapture')
          const resolved = await coordinator.resolveRecoverySwitch(record)
          if (resolved.kind !== 'rolled-back') return { kind: 'retry' }
          if (record.forkRecovery !== undefined) {
            if (
              !(await coordinator.checkForkRecoveryCapture(
                {
                  attempt: {
                    id: record.id,
                    source: record.source.key,
                    forkRecovery: record.forkRecovery,
                  },
                  reply,
                },
                params.recovery,
              ))
            )
              return { kind: 'retry', reason: 'target-behind' }
            return await coordinator.settleForkRecoveryCapture({ record, reply }, params.recovery)
          }
          const source = registrySourceExecutor(registry)
          const binding = await source.control.admit(record.source.key, 'recovery')
          return await reconcileRecoveryCapture({
            executor: source.executor,
            request: {
              binding,
              command: 'recovery.reconcile',
              input: [record, reply],
            },
          })
        },
        reconcileConfirmedRecovery,
        continuation,
        recoveryCompletion:
          continuation === null
            ? null
            : (input) => params.continuation.finishRecoveryContinuation({ ...input, continuation }),
      }
      const clock = groupDurableVersion(capability.entry, requested.groupID)
      for (const key of [
        'completion',
        'internalOperations',
        'control',
        'checkpoints',
        'settleAcceptedRecovery',
        'reconcileAcceptedRecovery',
        'recoveryCompletion',
      ] as const) {
        const writer = options[key]
        if (writer != null) bindDurableClock(clock, writer)
      }
      registryPeerExpectedClosure.set(options, (transition) => {
        if (disposed || buildToken !== token) return null
        if (transition !== undefined) token.expectedClosure = { transition }
        return token.expectedClosure
      })
      creating = params.createPeer({ ...requested }, options)
      try {
        peer = await creating
        sourceBuild.resolve(peer)
      } finally {
        creating = null
      }
      const expectedClosure = registryPeerExpectedClosure.get(options)
      if (expectedClosure !== undefined) registryPeerExpectedClosure.set(peer, expectedClosure)
      peers.add(peer)
      peerBuildTokens.set(peer, token)
      if (startingScheduler !== null) schedulers.set(peer, startingScheduler)
      if (disposed || generation !== retirementGeneration) return
      installed = true
    } finally {
      if (peer === undefined) sourceBuild.resolve(null)
      if (!installed) startingScheduler?.stop()
      startingScheduler = null
      if (!installed) {
        // A factory-time receive-ended notice holds until another build installs.
        if (buildToken === token) buildToken = null
        try {
          if (peer !== undefined) await stopPeer(peer)
        } finally {
          if (mls !== undefined && 'dispose' in mls && typeof mls.dispose === 'function')
            await mls.dispose()
        }
      }
    }
    key = { ...requested }
    current = peer
    stoppedAppDrain = null
    if (coldSource === undefined) {
      switchDrain = null
      switchReport = null
      coordinatorDraining = false
    }
    token.expectedClosure = null
    // Explicit manual installation consumes the previous run's coordinator failure.
    if (manualInstallation) failure = null
    // Only installation releases the previous lane's status, including synchronous factory notices.
    status = statusAfterWrite(
      status,
      token.ended === undefined
        ? coldSource !== undefined && switchDrain !== null
          ? switchDrain
          : { kind: 'running' }
        : { kind: 'receive-ended', ...token.ended },
      true,
      manualInstallation,
    )
    await refreshCondition()
  }
  const sourceDrainInitialised = defer<void>()
  let switchDrain: PendingAppDrain | null = null
  let switchRetryTransition: string | undefined
  let switchRetries = 0
  let switchReport: EvictionReport | null = null
  let coordinatorDraining = false
  const switchDrainWaiters = new Set<() => void>()
  function retrySwitchDrain(report: EvictionReport, error: unknown): void {
    if (switchReport !== report) return
    switchRetries++
    switchDrain = {
      kind: 'pending-app-drain',
      ...report,
      topics: (current?.appDrain()?.topics ?? []).map((topic) => ({
        ...topic,
        reason: 'fence-retry',
      })),
      attempts: switchRetries,
      nextRetryAt: null,
      lastError: error,
    }
    status = statusAfterWrite(status, switchDrain)
  }
  async function accept(
    record: CapturedRejoinRecord,
    source: RegistryRecoverySource,
  ): Promise<void> {
    if (
      !sameStoredValue(record.source.key, key) ||
      record.target.targetID !== target.targetID ||
      record.target.topicID !== target.topicID
    )
      throw new GroupStateConflictError('Recovery origin or target moved')
    if (
      !sameStoredValue(
        {
          ...source,
          stateVersion: record.source.stateVersion,
          lifetimeRevision: record.source.lifetimeRevision,
        },
        record.source,
      )
    )
      throw new AcceptedRecoveryOriginMovedError('Accepted recovery origin moved')
    if (record.position === undefined || record.verdict === undefined)
      throw new GroupStateConflictError('Confirmed recovery proof required')
    const proof: ResyncProof = {
      ...copyStoredValue(record.target),
      position: record.position,
      payloadDigest: record.payloadDigest,
      verdict: record.verdict.slice(),
    }
    const write = createRecoverySwitchFactory(record)
    if (source.trust.credential.id !== params.recovery.identity.id)
      throw new RecoveryCandidateError('Invalid captured recovery environment')
    const executor = registrySourceExecutor(registry)
    const binding = await executor.control.admit(key, 'recovery')
    const candidate = (
      await executor.executor.execute({
        binding,
        command: 'recovery.replay',
        input: {
          key,
          recordID: record.id,
          authorisationID: manualID(),
        },
      })
    ).value
    const staged = recoveryCandidateStaged(executor.executor, candidate)
    if (record.trigger === 'automatic') automaticRegistrySwitches.add(candidate)
    let activeReport: EvictionReport | undefined
    let cancelSourceRetry: (() => void) | undefined
    try {
      const request = {
        source,
        rejoinID: record.id,
        proof,
        write: toRegistrySwitchWrite({ record, staged, write: write(copyStoredValue(staged)) }),
      }
      const execution: AdmissionExecution = {}
      execution.drainSource = async (report, unreadable) => {
        const generation = manualGeneration
        switchReport = report
        activeReport = report
        if (switchRetryTransition !== report.transition) {
          switchRetryTransition = report.transition
          switchRetries = 0
        }
        coordinatorDraining = false
        switchDrain = {
          kind: 'pending-app-drain',
          ...report,
          ...(unreadable ? { lastError: new AppDrainSourceUnreadableError() } : {}),
          topics: [],
          attempts: switchRetries,
          nextRetryAt: null,
        }
        status = statusAfterWrite(status, switchDrain)
        sourceDrainInitialised.resolve()
        if (current === null && !unreadable && record.authorisationID == null) {
          const pendingDrain = switchDrain
          coordinatorDraining = true
          await ready
          if (disposed || preparingManual || generation !== manualGeneration)
            throw new EvictionRefused(report)
          await start(report.key, false, { confirmed: record })
          if (disposed || preparingManual || generation !== manualGeneration)
            throw new EvictionRefused(report)
          switchReport = report
          switchDrain = pendingDrain
          status = statusAfterWrite(status, pendingDrain)
          const started = current as Peer | null
          if (started !== null)
            cancelSourceRetry = removalLifecycle(sourceDrainAdmission(started))?.captureAbandon(
              report,
            )
          await started?.replay()
          if (disposed || preparingManual || generation !== manualGeneration)
            throw new EvictionRefused(report)
          coordinatorDraining = false
        }
        const peer = current
        if (peer !== null && cancelSourceRetry === undefined)
          cancelSourceRetry = removalLifecycle(sourceDrainAdmission(peer))?.captureAbandon(report)
        if (peer === null || unreadable || record.authorisationID != null) {
          coordinatorDraining = true
          if (record.authorisationID != null)
            await coordinator.skipSourceDrain(
              report,
              { unknownExtent: true },
              record.authorisationID,
            )
          let readabilityBackoff = 100
          let readabilityAttempts = 0
          for (;;) {
            const changed = defer<void>()
            switchDrainWaiters.add(changed.resolve)
            try {
              const version = capability.entry.writeVersion(key.groupID)
              const holder = registryRetainedIngress(registry, report.key)
              const ingress = holder.version()
              const exemption = await coordinator.sourceDrainExemption(report)
              if (disposed || generation !== manualGeneration) throw new EvictionRefused(report)
              if (exemption !== undefined) {
                execution.submit = {
                  validate(context) {
                    if (
                      context.startVersion(key.groupID) !== version ||
                      holder.version() !== ingress
                    )
                      throw new EvictionRefused(report)
                  },
                }
                break
              }
              sourceDrainInitialised.resolve()
              if (switchDrain !== null) {
                switchDrain = {
                  ...switchDrain,
                  attempts: ++readabilityAttempts,
                  nextRetryAt: Date.now() + readabilityBackoff,
                }
                status = statusAfterWrite(status, switchDrain)
              }
              const polling = new AbortController()
              try {
                await Promise.race([changed.promise, sleep(readabilityBackoff, polling.signal)])
              } finally {
                polling.abort()
              }
              if (disposed || generation !== manualGeneration) throw new EvictionRefused(report)
              readabilityBackoff = getRetryDelay(
                {
                  maxAttempts: 1,
                  backoff: {
                    initialMs: readabilityBackoff,
                    multiplier: 2,
                    maxMs: 15_000,
                    jitter: false,
                  },
                },
                2,
              )
              if (record.authorisationID == null) {
                const extent = await readDrainSource(capability.entry, report.key)
                if (!extent.unreadable) throw new EvictionRefused(report)
              }
            } finally {
              switchDrainWaiters.delete(changed.resolve)
            }
          }
          execution.retrySource = (error) => {
            retrySwitchDrain(report, error)
          }
          switchDrain = null
          coordinatorDraining = false
          status = statusAfterWrite(status, { kind: 'switching' })
          return
        }
        const outcome = await peer.drainSource(report)
        if (
          generation !== manualGeneration ||
          preparingManual ||
          disposed ||
          outcome.kind === 'aborted'
        ) {
          if (outcome.kind === 'proven') sourceDrainAdmission(peer)?.settled?.(outcome.token)
          throw new EvictionRefused(report)
        }
        let admission = sourceDrainAdmission(peer)
        if (admission === undefined) {
          if (appDrainObligatedProtocols(peer)?.length !== 0)
            throw new GroupStateConflictError('Source peer has no drain admission')
          const holder = registryRetainedIngress(registry, report.key)
          admission = {
            admit: () => ({
              ...report,
              basis: 'coverage',
              version: 0,
              observationHealth: 0,
              durable: {
                writeVersion: capability.entry.writeVersion(key.groupID),
                retainedIngress: holder.version(),
              },
            }),
            validate: (token, context) =>
              token.durable.writeVersion === context.startVersion(key.groupID) &&
              token.durable.retainedIngress === holder.version(),
          }
        }
        const token =
          outcome.kind === 'proven' && sourceDrainAdmission(peer) !== undefined
            ? outcome.token
            : admission.admit(report)
        if (token === null) throw new EvictionRefused(report)
        const selected = admission
        const lifecycle = removalLifecycle(selected)
        execution.prepareSource = (work) => lifecycle?.prepare(token, work) ?? work()
        execution.settleSource = () => selected.settled?.(token)
        execution.retrySource = (error) => {
          retrySwitchDrain(report, error)
          lifecycle?.retry(report, error)
        }
        execution.submit = {
          validate(context) {
            if (!selected.validate(token, context)) throw new EvictionRefused(report)
          },
        }
        switchDrain = null
        status = statusAfterWrite(status, { kind: 'switching' })
      }
      setAdmissionExecution(request, execution)
      await registry.switchIncarnation(candidate, request)
    } finally {
      cancelSourceRetry?.()
      automaticRegistrySwitches.delete(candidate)
      if (switchReport === activeReport) switchReport = null
    }
  }

  async function pause(delay: number): Promise<void> {
    if (disposed) return
    const detail =
      switchDrain?.lastError === undefined
        ? null
        : { ...switchDrain, nextRetryAt: Date.now() + delay }
    if (detail !== null) {
      switchDrain = detail
      status = statusAfterWrite(status, detail)
    }
    await new Promise<void>((resolve) => {
      wake = resolve
      timer = setTimeout(resolve, delay)
    })
    if (detail !== null && switchDrain === detail) {
      switchDrain = { ...detail, nextRetryAt: null }
      status = statusAfterWrite(status, switchDrain)
    }
    timer = undefined
    wake = undefined
  }
  async function moveCurrent(record: ManualRecoveryRecord): Promise<boolean> {
    if (manualStore === null) return false
    let runtime: { stateVersion: number; ledgerComplete: boolean }
    try {
      const access = await registry.access(key.groupID)
      if (!sameStoredValue(access.key, record.source)) return false
      runtime = {
        stateVersion: access.stateVersion(),
        ledgerComplete: (await access.read()).ledgerComplete,
      }
    } catch {
      return false // Unreadable state can only rejoin.
    }
    if (!(await manualStore.moveCurrent(record.id, runtime))) return false
    // Routing goes live only after the completed move is proven.
    manual = null
    manualStore = null
    await start(key, true)
    manualCompletion?.resolve({ ...key })
    manualCompletion = null
    return true
  }
  async function resume(): Promise<void> {
    const generation = manualGeneration
    let backoff = 100
    await discoverManual()
    if (disposed || generation !== manualGeneration) return
    if (manual !== null && manualStore !== null) {
      selectedTarget = await manualStore.resolveManualRecoveryTarget(manual.id)
      if (generation !== manualGeneration) return
      if (selectedTarget === null) {
        pendingReason = 'target-unresolved'
        status = statusAfterWrite(status, {
          kind: 'pending',
          reason: pendingReason,
          authorisationID: manual.id,
        })
        await refreshCondition()
        timer = setTimeout(() => {
          if (!disposed) void track(resume()).catch((error: unknown) => fail(error))
        }, 1000)
        return
      }
      target = { targetID: selectedTarget.id, topicID: selectedTarget.commitTopicID }
      pendingReason = undefined
      if (manual.stage === 'completed' && manual.attempt === null && manual.destination !== null) {
        key = { ...manual.destination }
        manual = null
        manualStore = null
      }
    }
    while (!disposed && generation === manualGeneration) {
      try {
        let record = await coordinator.readRecoveryRecord(manual?.source ?? key, manualID())
        if (disposed || generation !== manualGeneration) return
        const control = await capability.entry.read(key.groupID, (reads) =>
          reads.control(key.incarnation),
        )
        if (generation !== manualGeneration) return
        const lifetime = await capability.entry.read(key.groupID, (reads) => reads.lifetime())
        if (lifetime?.restorePending) throw new GroupUnavailableError({ reason: 'restore-pending' })
        if (record !== null && 'format' in record) {
          recoveryAttempt = { id: record.id, trigger: record.trigger }
          try {
            validateCapturedRecoveryRecord(record)
          } catch (cause) {
            throw new GroupStateConflictError('Invalid saved recovery record', { cause })
          }
          if (
            record.trigger !== 'automatic' &&
            (manual === null || record.authorisationID !== manual.id)
          )
            throw new GroupStateConflictError('Manual recovery requires host activation')
        }
        const hardHeld =
          control.forkHalt !== null ||
          isHardControlHold(control.controlHold) ||
          capability.held(key) === 'fork-halted'
        // Diagnose spent corruption before a same-key transport move or recovery refusal.
        const diagnoseSpent = !hardHeld
        if (diagnoseSpent) await diagnoseSpentSet()
        if (generation !== manualGeneration) return
        if (diagnoseSpent && capability.held(key) === 'spent-set-corrupt')
          throw new SpentSetCorruptError({ key })
        if (manual?.stage === 'authorised' && (await moveCurrent(manual))) return
        if (
          manual === null &&
          (capability.held(key) !== null ||
            controlSafetyHeld(control) !== null ||
            isHardControlHold(control.controlHold))
        )
          throw new GroupStateConflictError('Recovery source is held')
        if (
          record === null ||
          ('format' in record && (record.stage === 'built' || record.stage === 'published'))
        ) {
          await start(key)
          return
        }
        if (!('format' in record) || (record.stage !== 'confirmed' && record.stage !== 'adopted'))
          throw new GroupStateConflictError('Recovery record is not resumable')
        if (record.stage === 'confirmed' && record.switchMutationID === null) {
          const lifetime = await capability.entry.read(key.groupID, (reads) => reads.lifetime())
          if (lifetime?.activeIncarnation !== key.incarnation)
            throw new GroupStateConflictError('Recovery source moved')
          await coordinator.assignSwitchID(record)
          continue
        }
        switchBlock = await capability.switchBlocked(key)
        const resolved = await coordinator.resolveRecoverySwitch(record)
        if (disposed || generation !== manualGeneration) return
        if (resolved.kind === 'committed') {
          await start(resolved.destination, manualCompletion !== null)
          manualCompletion?.resolve(resolved.destination)
          manualCompletion = null
          pendingReason = undefined
          manual = null
          manualStore = null
          return
        }
        if (resolved.kind === 'rolled-back') {
          const control = await capability.entry.read(key.groupID, (reads) =>
            reads.control(key.incarnation),
          )
          if (
            manual === null &&
            (capability.held(key) !== null || controlSafetyHeld(control) !== null)
          )
            throw new GroupStateConflictError('Recovery source is held')
          const source = await registry.recoverySource(key.groupID)
          // Reread after source callbacks and completion writes have drained.
          record = await coordinator.readRecoveryRecord(manual?.source ?? key, manualID())
          if (record === null || !('format' in record) || record.stage !== 'confirmed')
            throw new GroupStateConflictError('Confirmed recovery moved after drainage')
          try {
            await accept(record, source)
          } catch (error) {
            if (
              !(
                error instanceof AcceptedRecoveryOriginMovedError ||
                error instanceof RegistryResyncRefusedError ||
                error instanceof RecoveryTargetBehindError
              )
            )
              throw error
            reconcileConfirmedRecovery = record.id
            if (current !== null) await stopPeer(current)
            await start(key)
            return
          }
          continue
        }
        status = statusAfterWrite(status, { kind: 'pending' })
      } catch (error) {
        if (disposed || generation !== manualGeneration) return
        if (error instanceof SpentSetCorruptError) {
          await persistSpentCondition(error)
          if (capability.held(key) === 'fork-halted') throw error
          if (manual !== null) {
            // The authorised row stays; recover() must still settle.
            manualCompletion?.reject(error)
            manualCompletion = null
          }
          await refreshCondition()
          return
        }
        if (error instanceof RetainedTrustUnavailableError)
          await registry.recoverySource(key.groupID)
        if (error instanceof RegistrySourceMovedError && backoff === 100) {
          backoff = 200
          continue
        }
        if (
          !(error instanceof RegistrySourceMovedError) &&
          (error instanceof PeerRemovedError ||
            error instanceof GroupStateConflictError ||
            error instanceof RegistryResyncRefusedError ||
            error instanceof RegistryRetireHookError ||
            error instanceof RecoveryCandidateError ||
            error instanceof GroupUnavailableError)
        )
          throw error
        // Retry provider failures through saved-ID resolution, never through a new candidate.
      }
      await pause(backoff)
      backoff = getRetryDelay(
        {
          maxAttempts: 1,
          backoff: { initialMs: backoff, multiplier: 2, maxMs: 15_000, jitter: false },
        },
        2,
      )
    }
  }
  function onConfirmedRecovery(handoff: ConfirmedRecoveryHandoff): void {
    void handoff.completion.catch(() => {})
    if (
      disposed ||
      status.kind === 'failed' ||
      status.kind === 'source-revoked' ||
      worker !== null ||
      !sameStoredValue(handoff.record.source.key, key)
    )
      return
    const generation = manualGeneration
    const completion = handoff.completion
    const running = toPromise(async () => {
      await completion
      if (generation !== manualGeneration) return
      await ready
      if (!disposed) await resume()
    })
    worker = running
    track(running)
    void running
      .catch((error: unknown) => {
        if (generation === manualGeneration) fail(error, handoff.record)
      })
      .finally(() => {
        if (worker === running) worker = null
      })
  }
  async function activateManual(record: ManualRecoveryRecord): Promise<GroupKey> {
    registryRetirement(registry).assertEntry(record.source)
    if (disposed) throw new GroupStateConflictError('Recovery peer disposed')
    if (manualCompletion?.id === record.id) return await manualCompletion.promise
    if (manualCompletion !== null)
      throw new GroupStateConflictError('Another manual recovery is running')
    preparingManual = true
    try {
      await giveUpSource('manual-recovery')
    } catch (error) {
      preparingManual = false
      throw error
    }
    const completion = defer<GroupKey>()
    const promise = completion.promise
    manualCompletion = { id: record.id, ...completion }
    void promise.catch(() => {})
    const running = (async () => {
      const source = current
      if (source !== null) await stopPeer(source)
      if (timer !== undefined) clearTimeout(timer)
      wake?.()
      await capability.entry.read(record.source.groupID, async (reads) => {
        const saved = manualRecoveryAttempt(await reads.checkpoints(), record.source, record.id)
        if (
          saved.stage !== 'authorised' ||
          !sameStoredValue(saved.choice, record.choice) ||
          (await reads.lifetime())?.activeIncarnation !== record.source.incarnation
        )
          throw new GroupStateConflictError('Manual recovery source or authority moved')
      })
      manual = copyStoredValue(record)
      manualStore = coordinator.manualStore(record.source, params.resolveTarget)
      key = { ...record.source }
      status = statusAfterWrite(status, { kind: 'switching' })
      preparingManual = false
      if (timer !== undefined) clearTimeout(timer)
      await resume()
    })()
    void track(running).catch((error: unknown) => {
      preparingManual = false
      manualCompletion?.reject(error)
      fail(error)
    })
    return await promise
  }
  const copyDrain = (drain: PendingAppDrain | null): PendingAppDrain | null =>
    drain === null
      ? null
      : {
          ...drain,
          key: { ...drain.key },
          evicted: [...drain.evicted],
          topics: drain.topics.map((topic) => ({ ...topic })),
        }
  const appDrain = () =>
    current !== null
      ? copyDrain(current.appDrain() ?? switchDrain)
      : copyDrain(switchDrain ?? stoppedAppDrain)

  function cancelRecovery(): void {
    manualGeneration++
    worker = null
    for (const wake of switchDrainWaiters) wake()
    startingScheduler?.stop()
    if (timer !== undefined) clearTimeout(timer)
    wake?.()
  }
  async function giveUpSource(cause: 'manual-recovery' | 'successor'): Promise<void> {
    if (current !== null) await giveUpAppDrain(current, cause)
    retirementGeneration++
    // A rejected successor retirement must leave the existing recovery retry alive.
    if (cause === 'manual-recovery') cancelRecovery()
  }
  const giveUps = registryPeerAppDrainGiveUp.get(registry) ?? new Map()
  registryPeerAppDrainGiveUp.set(registry, giveUps)
  const giveUpSuccessor = async (source: GroupKey) => {
    if (!sameStoredValue(source, key)) throw new GroupStateConflictError('App drain source moved')
    const previousGeneration = retirementGeneration
    const previousPreparing = preparingManual
    await giveUpSource('successor')
    const fencedGeneration = retirementGeneration
    preparingManual = true
    return (retired: boolean) => {
      if (retired) {
        cancelRecovery()
        return
      }
      preparingManual = previousPreparing
      // Restore the installed source's callbacks unless another retirement superseded it.
      if (retirementGeneration === fencedGeneration) retirementGeneration = previousGeneration
    }
  }
  giveUps.set(key.groupID, giveUpSuccessor)
  const unbindManual = bindRegistryManualRunner(registry, key.groupID, activateManual)
  const initialResume = track(registry.start().then(resume))
  const ready = track(Promise.race([initialResume, sourceDrainInitialised.promise]))
  void ready.catch(() => {})
  void initialResume.catch((error: unknown) => {
    fail(error)
  })
  return {
    runManualRecovery: (record) => {
      if (record.source.groupID !== key.groupID)
        return Promise.reject(
          new GroupStateConflictError('Manual recovery belongs to another group'),
        )
      return coordinator.runManual(record)
    },
    peer: () => current,
    installedKey: () => ({ ...key }),
    appDrain,
    skipAppDrain: async (options) => {
      await registry.start()
      const lifetime = await capability.entry.read(key.groupID, (reads) => reads.lifetime())
      if (lifetime?.restorePending) throw new GroupUnavailableError({ reason: 'restore-pending' })
      if (current !== null && !coordinatorDraining) await current.skipAppDrain(options)
      else {
        await coordinator.skipSourceDrain(switchReport, options)
        for (const wake of switchDrainWaiters) wake()
      }
    },
    listAppDrainNotices: () => coordinator.listAppDrainNotices(key.groupID),
    ackAppDrainNotice: (id) => coordinator.ackAppDrainNotice(key.groupID, id),
    status: () => {
      const drain = appDrain()
      const conditioned =
        conditionStatus === null ? status : statusWithPrecedence(status, conditionStatus)
      const visible = drain == null ? conditioned : statusWithPrecedence(conditioned, drain)
      const projected =
        switchBlock === null
          ? visible
          : statusWithPrecedence(visible, {
              kind: 'switch-blocked',
              ...copyStoredValue(switchBlock),
            })
      return projected.kind === 'not-member' ? copyStoredValue(projected) : { ...projected }
    },
    ready,
    dispose() {
      assertOpenedDeliveryEntry(openedDeliveryContext, { key })
      if (disposed) return
      disposed = true
      for (const wake of switchDrainWaiters) wake()
      stopExpectedClosure()
      buildToken = null
      startingScheduler?.stop()
      for (const scheduler of schedulers.values()) scheduler.stop()
      stopSwitchBlock()
      status = statusAfterWrite(status, { kind: 'disposed' })
      if (timer !== undefined) clearTimeout(timer)
      wake?.()
      unregister()
      unobserve()
      unbindManual()
      if (giveUps.get(key.groupID) === giveUpSuccessor) giveUps.delete(key.groupID)
      manualCompletion?.reject(new GroupStateConflictError('Recovery peer disposed'))
      if (conditionTimer !== undefined) clearTimeout(conditionTimer)
      for (const peer of peers) void track(peer.dispose()).catch(() => {})
    },
    async drained() {
      assertOpenedDeliveryEntry(openedDeliveryContext, { key })
      if (!disposed) throw new Error('Call dispose() before drained()')
      while (pending.size > 0) await Promise.allSettled([...pending])
      await Promise.all([...peers].map((peer) => peer.drained()))
      if (failure !== null) throw failure.error
    },
  }
}
