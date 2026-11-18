import { decodeClientState, encodeClientState, type GroupHandle, relinquishSend } from '@kumiai/mls'
import {
  APP_TOPIC_LABEL,
  type CheckpointRecord,
  type ControlSnapshot,
  controlSafetyHeld,
  type EvictionReport,
  effectiveRecoveryEpochFloor,
  type GroupKey,
  isHardControlHold,
  RecoveryTargetBehindError,
  type SafetyHold,
  type StagedAdoption,
  type StoredRejoinRecord,
} from '@kumiai/rpc'

import { branchAbandonmentPreparer, writeBranchAbandonment } from '../branch-history.js'
import { currentCheckpointFact, prepareCheckpointInstallation } from '../checkpoint-capture.js'
import {
  afterClosingRelease,
  CLOSING_DISCARD_SUPERSEDED,
  observeSourceClosure,
  onClosingSubmit,
  persistenceDigest,
  retirementDomain,
} from '../closing-preparation.js'
import {
  type ClosingMutation,
  type ClosingPreparation,
  coordinatorBinding,
  type EntryCapability,
  type EntryReads,
  entryReadsAttempt,
} from '../entry-capability.js'
import {
  hasActiveManualRecovery,
  manualRecoveryAttempt,
  saveManualRecovery,
} from '../manual-recovery.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import { ownerAttemptFenceRefused } from '../owner-queue.js'
import { isStoredOpenFailure } from '../persistence-codec.js'
import {
  DisplacedGroupHandleError,
  GroupStateConflictError,
  GroupStateUncertainError,
  RegistryResyncRefusedError,
  RegistrySourceMovedError,
  StorageOutcomeUnknownError,
} from '../persistence-errors.js'
import type { GroupPersistence, GroupTransaction } from '../persistence-types.js'
import {
  inspectRecoveryCapture,
  recoveryBindingRequest,
  restoreRecoveryCandidateGroupInScope,
  validateRecoveryCandidateInScope,
} from '../recovery.js'
import { decodeCapturedRecoveryCandidate, decodeRecoveryCandidate } from '../recovery-codec.js'
import { recoveryRecordKey } from '../recovery-request-keys.js'
import { recoveryTrustDigest } from '../recovery-trust-digest.js'
import { clearGroupCondition } from '../safety-conditions.js'
import {
  type AdmissionExecution,
  admissionExecutionOf,
  setAdmission,
  transferAdmission,
} from './admission-configuration.js'
import type { ColdEnvironment } from './cold.js'
import {
  checkForkRecoveryCaptureInReads,
  readRecoveryRecordInReads,
} from './recovery-coordinator.js'
import {
  capturedRecord,
  type Reservation,
  reservationEnvelope,
  reserveFromBytes,
  restoreCaptured,
} from './reserve.js'
import { prepareIncarnationRetirement, retireIncarnation } from './retired.js'
import {
  assertRetirementDrained,
  type RegistryRetirement,
  RetirementWorkChangedError,
} from './retirement.js'
import { accountedAdministrativeVersion } from './runtime-facts.js'
import { readRecoverySource } from './source.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import type { registrySourceExecutor } from './source-executor.js'
import type { SourceBinding, SourceExecutor } from './source-executor-types.js'
import {
  ownedRecoveryScope,
  RecoveryBindingRenewal,
  type RecoveryCommands,
  type RecoveryRenewal,
  registerRecoveryEntryRunner,
  scopedRecoveryEnvironment,
} from './source-recovery-commands.js'
import { recoveryTrustFor } from './trust.js'
import type {
  LegacyRegistryRecoverySource,
  ManagedRecoveryCandidate,
  RegistryRecoverySource,
  RegistrySwitchParams,
  RegistrySwitchWrite,
} from './types.js'
import { type RecoveryEnvironment, validateRegistryHandle } from './validation.js'
import { verifyRegistryResync } from './verdict.js'

// Explicit host requests and automatic recovery carry separate retirement authority.
export const automaticRegistrySwitches = new WeakSet<ManagedRecoveryCandidate>()

type ManagedCandidate = {
  binding: SourceBinding
  record: StoredRejoinRecord
  staged: StagedAdoption
  retry: boolean
  automatic: boolean
  retryBinding?: SourceBinding
  accepted?: { source: RegistrySwitchParams['source']; proof: RegistrySwitchParams['proof'] }
  source: RegistryRecoverySource
}
const managedCandidates = new WeakMap<SourceExecutor, Map<string, ManagedCandidate>>()
const replayEnvironments = new WeakMap<SourceExecutor, ColdEnvironment>()

export function recoveryCandidateStaged(
  executor: SourceExecutor,
  candidate: ManagedRecoveryCandidate,
) {
  const saved = managedCandidates.get(executor)?.get(candidate.id)
  if (saved === undefined) throw new GroupStateConflictError('Unknown recovery candidate')
  return copyStoredValue(saved.staged)
}

async function restoreRecordInScope(params: {
  record: StoredRejoinRecord
  reads: EntryReads
  source: RegistryRecoverySource
  scope: SourceCryptoScope
  environment: RecoveryEnvironment
  cold: ColdEnvironment
}): Promise<GroupHandle> {
  const { record, source, scope } = params
  const requestKey = await recoveryRecordKey(params.reads, record)
  scope.assertLive()
  if ('format' in record) {
    await validateRecoveryCandidateInScope({
      record,
      requestKey,
      source,
      environment: {
        ...params.environment,
        assertNotTerminal: scope.assertLive,
        accept: async () => {
          throw new Error('Validation cannot install')
        },
      },
    })
    return scope.protect(
      await scope.call(() =>
        restoreRecoveryCandidateGroupInScope({
          source,
          candidate: record.candidate,
          requestKey,
          environment: {
            ...params.environment,
            assertNotTerminal: scope.assertLive,
            denySend: true,
            accept: async () => {
              throw new Error('Replay cannot install')
            },
          },
        }),
      ),
    )
  }
  const snapshot =
    'format' in record
      ? decodeCapturedRecoveryCandidate(record.candidate, requestKey)
      : decodeRecoveryCandidate(record.candidate, requestKey)
  scope.assertLive()
  const candidate = scope.protect(
    await scope.call(() =>
      restoreCaptured(params.cold, {
        ...source.key,
        incarnation: source.key.incarnation + 1,
        version: 1,
        deleted: false,
        terminal: false,
        epoch: snapshot.epoch,
        epochAuthenticator: new Uint8Array(snapshot.state.keySchedule.epochAuthenticator),
        state: encodeClientState(snapshot.state),
        credential: source.trust.credential,
        ledger: snapshot.replyLedger,
        senderHWM: 0,
      }),
    ),
  )
  scope.assertLive()
  if (
    !sameStoredValue(record.candidateIdentity, {
      ...source.key,
      incarnation: source.key.incarnation + 1,
      epoch: Number(candidate.epoch),
      authenticator: candidate.state.keySchedule.epochAuthenticator,
    })
  )
    throw new RegistryResyncRefusedError({ reason: 'candidate' })
  return candidate
}

export async function replayRecoveryInScope(params: {
  executor: SourceExecutor
  binding: SourceBinding
  reads: EntryReads
  source: RegistryRecoverySource
  scope: SourceCryptoScope
  environment: RecoveryEnvironment
  input: RecoveryCommands['recovery.replay']['input']
}): Promise<ManagedRecoveryCandidate> {
  const { input, scope } = params
  if (!sameStoredValue(input.key, params.binding.key))
    throw new GroupStateConflictError('Recovery replay source moved')
  // Admission precedes even the record lookup: removal may also have deleted the record.
  const record = confirmedRecord(
    await readRecoveryRecordInReads(params.reads, input.key, input.authorisationID),
    input.recordID,
  )
  const cold = replayEnvironments.get(params.executor)
  if (cold === undefined) throw new GroupStateConflictError('Missing recovery replay environment')
  const candidate = await restoreRecordInScope({ ...params, record, cold })
  scope.assertLive()
  const saved: ManagedCandidate = {
    binding: copyStoredValue(params.binding),
    record: copyStoredValue(record),
    staged: {
      incarnation: record.candidateIdentity.incarnation,
      epochAfter: Number(candidate.epoch),
      removed: candidate.state.groupActiveState.kind === 'removedFromGroup',
      epochAuthenticator: new Uint8Array(candidate.state.keySchedule.epochAuthenticator),
    },
    source: copyStoredValue(params.source),
    retry: false,
    automatic: false,
  }
  const id = crypto.randomUUID()
  const rows = managedCandidates.get(params.executor) ?? new Map<string, ManagedCandidate>()
  rows.set(id, saved)
  managedCandidates.set(params.executor, rows)
  // Keep only the validated envelope and public association, never the restored handle.
  return { id }
}

function exactFields(
  value: unknown,
  fields: Array<string>,
): asserts value is Record<string, unknown> {
  if (
    value === null ||
    typeof value !== 'object' ||
    Array.isArray(value) ||
    Reflect.ownKeys(value).length !== fields.length ||
    !fields.every((field) => Object.hasOwn(value, field))
  )
    throw new TypeError('Restricted registry switch write required')
}

function validateWrite(value: RegistrySwitchWrite): void {
  exactFields(value, ['mutationID', 'source', 'destination'])
  exactFields(
    value.source,
    value.source.authorisationID === undefined ? ['rejoinID'] : ['rejoinID', 'authorisationID'],
  )
  exactFields(value.destination, ['control'])
  exactFields(value.destination.control, ['cursor'])
  exactFields(value.destination.control.cursor, ['position', 'epoch'])
  if (
    typeof value.mutationID !== 'string' ||
    value.mutationID.length === 0 ||
    (value.source.authorisationID !== undefined &&
      (typeof value.source.authorisationID !== 'string' ||
        value.source.authorisationID.length === 0)) ||
    typeof value.source.rejoinID !== 'string' ||
    value.source.rejoinID.length === 0 ||
    typeof value.destination.control.cursor.position !== 'string' ||
    value.destination.control.cursor.position.length === 0 ||
    !Number.isSafeInteger(value.destination.control.cursor.epoch) ||
    value.destination.control.cursor.epoch < 0
  )
    throw new TypeError('Invalid registry switch write')
}

function confirmedRecord(record: StoredRejoinRecord | null, rejoinID: string): StoredRejoinRecord {
  if (record?.id !== rejoinID || record.stage !== 'confirmed')
    throw new RegistryResyncRefusedError({ reason: 'unaccepted' })
  return record
}

function matchSource(
  actual: LegacyRegistryRecoverySource | RegistryRecoverySource,
  expected: LegacyRegistryRecoverySource | RegistryRecoverySource,
): void {
  const sameTrust =
    'trustDigest' in expected
      ? 'trustDigest' in actual &&
        actual.trustDigest === expected.trustDigest &&
        recoveryTrustDigest(expected.trust) === expected.trustDigest
      : sameStoredValue(actual.trust, expected.trust)
  if (
    !sameStoredValue(actual.key, expected.key) ||
    !sameStoredValue(actual.identity, expected.identity) ||
    !sameTrust
  )
    throw new GroupStateConflictError('Registry switch source moved')
  if (
    actual.stateVersion !== expected.stateVersion ||
    actual.lifetimeRevision !== expected.lifetimeRevision
  )
    throw new RegistrySourceMovedError('Registry switch source moved')
}

type RetirementRetry = {
  source: GroupKey
  at: number
  outcomeID: string
  guardsDigest: Uint8Array
}

async function retirementGuards(reads: EntryReads, key: GroupKey): Promise<Uint8Array> {
  return persistenceDigest({
    source: await readRecoverySource(reads, key.groupID),
    lifetime: await reads.lifetime(),
    control: await reads.control(key.incarnation),
    outbox: await reads.outbox(key.incarnation),
    checkpoints: await reads.checkpoints(),
  })
}

export function createRegistrySwitch<TTx extends GroupTransaction>(environment: {
  persistence: GroupPersistence<TTx>
  capability: EntryCapability<TTx>
  retirement: RegistryRetirement
  cold: ColdEnvironment
  recovery: RecoveryEnvironment
  ownerDID: string
  start(): Promise<void>
  held(key: GroupKey): SafetyHold
  source(): ReturnType<typeof registrySourceExecutor>
}) {
  const { persistence, capability, retirement } = environment
  const retirementPlans = new Map<string, RetirementRetry>()
  const planObservers = new Map<string, () => void>()
  let disposed = false
  function purgePlans(groupID: string): void {
    for (const [id, plan] of retirementPlans)
      if (plan.source.groupID === groupID) retirementPlans.delete(id)
  }
  function observePlans(groupID: string): void {
    if (planObservers.has(groupID) || disposed) return
    planObservers.set(
      groupID,
      capability.observe(groupID, () => purgePlans(groupID)),
    )
  }
  const coordinator = coordinatorBinding(persistence)
  if (coordinator === null) throw new GroupStateConflictError('Missing switch coordinator')
  const stopClosure = observeSourceClosure(coordinator, (key) => purgePlans(key.groupID))
  async function switchIncarnation(
    input: ManagedRecoveryCandidate,
    params: RegistrySwitchParams,
  ): Promise<{ key: GroupKey; reservation: Reservation | null }> {
    capability.assertRoot()
    validateWrite(params.write)
    retirement.assertEntry(() => params.source.key)
    const candidate = copyStoredValue(input)
    const automatic = automaticRegistrySwitches.delete(input)
    const request = copyStoredValue(params)
    transferAdmission(params, request)
    await environment.start()
    const source = environment.source()
    const saved = managedCandidates.get(source.executor)?.get(candidate.id)
    const replay = await semanticReplay(candidate, request)
    if (replay !== null) return { key: replay, reservation: null }
    // Device admission precedes G and any access to the private envelope.
    const binding =
      saved !== undefined && !saved.retry
        ? copyStoredValue(saved.binding)
        : await source.control.admit(request.source.key, 'recovery')
    if (saved === undefined) throw new GroupStateConflictError('Unknown recovery candidate')
    if (!sameStoredValue(binding, saved.binding) && !saved.retry)
      throw new GroupStateConflictError('Recovery candidate binding is superseded')
    if (!sameStoredValue(binding, saved.binding)) saved.retryBinding = copyStoredValue(binding)
    saved.automatic = automatic
    const execution = admissionExecutionOf(request)
    try {
      if (execution.drainSource !== undefined) {
        let unreadable = false
        const state = await capability
          .read(request.source.key.groupID, (reads) => reads.state(request.source.key.incarnation))
          .catch((error: unknown) => {
            if (!isStoredOpenFailure(error)) throw error
            unreadable = true
            return null
          })
        const report = await capability.read(request.source.key.groupID, async () => {
          let decoded: ReturnType<typeof decodeClientState>
          try {
            if (state != null && !state.deleted && state.state !== null)
              decoded = decodeClientState(state.state)
          } catch {
            // Unsupported or malformed private state needs explicit unknown-extent authority.
            unreadable = true
          }
          unreadable ||= decoded === undefined
          const epoch = request.source.trust.installed.epoch
          const report: EvictionReport = {
            key: { ...request.source.key },
            lifecycleGeneration: binding.generation,
            transition: request.write.mutationID,
            path: 'replacement',
            fromEpoch: epoch,
            toEpoch: saved.staged.epochAfter,
            removal: false,
            evicted: [
              ...new Set([
                epoch,
                ...Array.from(decoded?.historicalReceiverData.keys() ?? [], Number),
              ]),
            ].sort((a, b) => a - b),
          }
          return report
        })
        // Release the read entry before awaiting delivery or completion roots.
        await execution.drainSource(report, unreadable)
        const refreshed = await capability.read(report.key.groupID, (reads) =>
          readRecoverySource(reads, report.key.groupID),
        )
        try {
          matchSource(refreshed, {
            ...request.source,
            stateVersion: refreshed.stateVersion,
            lifetimeRevision: refreshed.lifetimeRevision,
            identity: refreshed.identity,
          })
        } catch (cause) {
          if (!(cause instanceof GroupStateConflictError)) throw cause
          throw new RegistrySourceMovedError('Source key or trust changed during drainage', {
            cause,
          })
        }
        request.source = refreshed
      }
      const executionRequest = {
        binding,
        command: 'recovery.switch.prepare' as const,
        input: [candidate, request] as RecoveryCommands['recovery.switch.prepare']['input'],
      }
      transferAdmission(request, executionRequest)
      const completed = await source.executor.execute(executionRequest)
      const result = switchResults.get(completed.value)
      if (result === undefined) throw new GroupStateConflictError('Switch did not settle')
      switchResults.delete(completed.value)
      return result
    } catch (error) {
      if (execution.fenceRefused?.()) execution.retrySource?.(error)
      throw error
    } finally {
      execution.settleSource?.()
    }
  }

  async function semanticReplay(
    input: ManagedRecoveryCandidate,
    params: RegistrySwitchParams,
  ): Promise<GroupKey | null> {
    const { source, rejoinID, proof, write } = params
    return capability.read(source.key.groupID, async (reads) => {
      const record = await readRecoveryRecordInReads(
        reads,
        source.key,
        write.source.authorisationID,
      )
      if (record?.stage !== 'adopted') return null
      const saved = managedCandidates.get(environment.source().executor)?.get(input.id)
      const destination = { ...source.key, incarnation: source.key.incarnation + 1 }
      const metadata = await reads.metadata(destination.incarnation)
      const trust = await reads.trust()
      if (
        saved === undefined ||
        record.id !== rejoinID ||
        write.source.rejoinID !== rejoinID ||
        !sameStoredValue(record, {
          ...saved.record,
          stage: 'adopted',
          ...('format' in record ? { destinationKey: destination } : {}),
        }) ||
        !sameStoredValue(record.candidateIdentity, metadata?.initialIdentity) ||
        !trust?.spentEpochAuthenticators.some((value) =>
          sameStoredValue(value, record.candidateIdentity.authenticator),
        ) ||
        !sameStoredValue(write.destination.control.cursor, {
          position: record.position,
          epoch: record.epochAfter,
        }) ||
        proof.position !== record.position ||
        proof.payloadDigest !== record.payloadDigest ||
        !sameStoredValue(proof.verdict, record.verdict) ||
        !sameStoredValue(source, saved.accepted?.source ?? saved.source) ||
        (saved.accepted !== undefined && !sameStoredValue(proof, saved.accepted.proof)) ||
        ('format' in record &&
          (!sameStoredValue(record.target, {
            targetID: proof.targetID,
            topicID: proof.topicID,
            groupInfoEpoch: proof.groupInfoEpoch,
            groupInfoAuthenticator:
              'groupInfoAuthenticator' in proof ? proof.groupInfoAuthenticator : undefined,
            captureHead: proof.captureHead,
          }) ||
            record.switchMutationID !== write.mutationID))
      )
        throw new RegistryResyncRefusedError({ reason: 'tuple' })
      return destination
    })
  }
  async function switchOwned(
    input: ManagedRecoveryCandidate,
    params: RegistrySwitchParams,
    binding: SourceBinding,
    signal: AbortSignal,
    execution: AdmissionExecution,
    unadmittedVersion?: number,
  ): Promise<{
    result: { key: GroupKey; reservation: Reservation | null }
    closing: ClosingMutation
  }> {
    if (execution.admission !== undefined) setAdmission(params, execution.admission)
    validateWrite(params.write)
    retirement.assertEntry(() => params.source.key)
    const automatic =
      managedCandidates.get(environment.source().executor)?.get(input.id)?.automatic === true
    const { source, rejoinID, proof, write } = copyStoredValue(params)
    const groupID = source.key.groupID
    const planKey = JSON.stringify([groupID, write.mutationID])
    observePlans(groupID)
    const destination = { groupID, incarnation: source.key.incarnation + 1 }
    const cursor = { position: proof.position, epoch: write.destination.control.cursor.epoch }
    if (
      write.source.rejoinID !== rejoinID ||
      !sameStoredValue(write.destination.control.cursor, cursor)
    )
      throw new RegistryResyncRefusedError({ reason: 'tuple' })
    execution.fenceRefused = undefined
    const fenceRefused = () => execution.fenceRefused?.() ?? false
    let closingPreparation: ClosingPreparation | undefined
    let frozenClosing: ClosingMutation | undefined
    const authorisationID = write.source.authorisationID
    function assertChoice(records: Array<CheckpointRecord>): void {
      if (authorisationID === undefined && hasActiveManualRecovery(records, source.key))
        throw new GroupStateConflictError('Manual recovery owns the source')
    }
    function assertSafety(control: ControlSnapshot): void {
      if (authorisationID !== undefined) return
      const pending = environment.held(source.key)
      const reason = pending === 'fork-halted' ? pending : (controlSafetyHeld(control) ?? pending)
      if (reason !== null) throw new RegistryResyncRefusedError({ reason })
      if (isHardControlHold(control.controlHold))
        throw new GroupStateConflictError('Recovery source is held')
    }
    let resolved: 'committed' | 'rolled-back' | undefined
    try {
      resolved = await persistence.resolve(groupID, write.mutationID)
    } catch (error) {
      if (!(error instanceof GroupStateUncertainError)) throw error
    }
    const replay = await capability.read(groupID, async (reads) => {
      if ([...retirementPlans.values()].some((plan) => plan.source.groupID === groupID)) {
        const guardsDigest = await retirementGuards(reads, source.key)
        for (const plan of retirementPlans.values()) {
          if (plan.source.groupID !== groupID || sameStoredValue(plan.guardsDigest, guardsDigest))
            continue
          const invalidRetry = retirementPlans.has(planKey)
          purgePlans(groupID)
          if (invalidRetry)
            throw new GroupStateConflictError('Closing rollback retry source or domain moved')
          break
        }
      }
      await ownedRecoveryScope(environment.source().executor, binding, reads, signal)
      assertChoice(await reads.checkpoints())
      const control = await reads.control(source.key.incarnation)
      const manual =
        authorisationID === undefined
          ? null
          : manualRecoveryAttempt(await reads.checkpoints(), source.key, authorisationID)
      const record = manual === null ? control.rejoin : manual.attempt
      if (record !== null && 'format' in record && record.switchMutationID !== write.mutationID)
        throw new RegistryResyncRefusedError({ reason: 'tuple' })
      if (record?.stage === 'adopted') {
        if (record.id !== rejoinID) throw new RegistryResyncRefusedError({ reason: 'unaccepted' })
        // Durable adoption proves this semantic replay even after later markers or retirement.
        return true
      }
      if (resolved === 'committed')
        throw new GroupStateConflictError('Committed switch lacks matching adopted evidence')
      assertSafety(control)
      if (manual !== null && manual.stage !== 'authorised')
        throw new GroupStateConflictError('Manual recovery already completed')
      confirmedRecord(record, rejoinID)
      return false
    })
    if (replay)
      throw new GroupStateConflictError('Switch concurrently adopted; resolve saved mutation')

    retirement.assertAvailable(groupID)
    await environment.start()
    const { control, initialSource } = await capability.read(groupID, async (reads) => ({
      initialSource: await readRecoverySource(reads, groupID),
      control: await reads.control(source.key.incarnation),
    }))
    assertSafety(control)
    if (automatic && control.commitOnce !== null) {
      let renewal: RecoveryRenewal | undefined
      for (;;) {
        const inspected = await capability.read(groupID, async (reads) => {
          const scope = await ownedRecoveryScope(
            environment.source().executor,
            binding,
            reads,
            signal,
          )
          const current = await readRecoverySource(reads, groupID)
          matchSource(current, source)
          const record = confirmedRecord(
            await readRecoveryRecordInReads(reads, source.key, authorisationID),
            rejoinID,
          )
          if (
            !('format' in record) ||
            record.trigger !== 'automatic' ||
            authorisationID !== undefined
          )
            throw new RegistryResyncRefusedError({ reason: 'tuple' })
          const captured = decodeCapturedRecoveryCandidate(
            record.candidate,
            await recoveryRecordKey(reads, record),
          )
          const request =
            current.trust.binding === null
              ? undefined
              : recoveryBindingRequest(
                  current.key.groupID,
                  current.trust.binding.id,
                  current.trust.binding,
                )
          if (renewal !== undefined && !sameStoredValue(renewal.request, request))
            throw new DisplacedGroupHandleError('Recovery binding renewal answered another request')
          let inspected: Awaited<ReturnType<typeof inspectRecoveryCapture>>
          try {
            inspected = await inspectRecoveryCapture({
              source: current,
              reply: {
                sealed: captured.attestedReply,
                requestID: captured.requestID,
                requestKey: await recoveryRecordKey(reads, record),
                epochFloor: null,
              },
              environment: {
                ...scopedRecoveryEnvironment(environment.recovery, scope),
                recoveryBinding: async (request) => {
                  scope.assertLive()
                  if (renewal !== undefined) {
                    if (!sameStoredValue(renewal.request, request))
                      throw new DisplacedGroupHandleError(
                        'Recovery binding renewal answered another request',
                      )
                    return copyStoredValue(renewal.binding)
                  }
                  throw new RecoveryBindingRenewal(request, current)
                },
              },
            })
          } catch (error) {
            if (!(error instanceof RecoveryBindingRenewal)) throw error
            return { renewal: error.request }
          }
          if (
            inspected === null ||
            inspected.epoch <= (current.identity?.epoch ?? 0) ||
            inspected.epoch !== record.target.groupInfoEpoch ||
            !sameStoredValue(inspected.authenticator, record.target.groupInfoAuthenticator)
          )
            throw new RegistryResyncRefusedError({ reason: 'tuple' })
          return null
        })
        if (inspected === null) break
        // Public renewal runs after release. The next read revalidates the original binding and source.
        renewal = copyStoredValue({
          request: inspected.renewal,
          binding:
            (await environment.recovery.recoveryBinding?.(copyStoredValue(inspected.renewal))) ??
            null,
        })
      }
    }
    // A losing attempt never obtains a settlement capable of lifting the winner's fence.
    const attempt = retirement.beginRetirement(source.key, { reversible: true })
    let drainedStateVersion = initialSource.stateVersion
    const stopDrainObservation = capability.observe(groupID, (observation) => {
      const version = accountedAdministrativeVersion(observation, source.key)
      if (version === drainedStateVersion + 1) drainedStateVersion = version
    })
    let stopObservation = () => {}
    let hooked = false
    let retryPlan: RetirementRetry | undefined
    let createdRetryPlan: RetirementRetry | undefined
    function settle(outcome: 'committed' | 'rolled-back'): void {
      if (outcome === 'committed') {
        const saved = managedCandidates.get(environment.source().executor)?.get(input.id)
        if (saved !== undefined) saved.accepted = copyStoredValue({ source, proof })
        purgePlans(groupID)
      } else if (retryPlan !== undefined && !disposed) {
        retirementPlans.set(planKey, retryPlan)
        const saved = managedCandidates.get(environment.source().executor)?.get(input.id)
        if (saved !== undefined) saved.retry = true
      }
      execution.lease?.release()
      attempt.settle(outcome)
      stopObservation()
    }
    try {
      for (;;) {
        const preparation = await (execution.prepareSource?.(() => attempt.prepare()) ??
          attempt.prepare())
        if (preparation.remaining !== 0)
          throw new RetirementWorkChangedError('Opened preparation has remaining work')
        assertSafety(
          await capability.read(groupID, (reads) => reads.control(source.key.incarnation)),
        )
        matchSource(initialSource, source)
        const drainedSource = await capability.read(groupID, (reads) =>
          readRecoverySource(reads, groupID),
        )
        matchSource(
          { ...drainedSource, lifetimeRevision: source.lifetimeRevision },
          { ...source, stateVersion: drainedStateVersion },
        )
        try {
          // The registry projection runs first, retaining listener dispatch until owner release.
          stopObservation = capability.observe(groupID, (observation) => {
            if (observation.mutationID === write.mutationID) settle('committed')
          })
          const result = await capability.run(
            { groupID, mutationID: write.mutationID },
            async (reads, closing) => {
              const ownerAttempt = entryReadsAttempt(reads)
              execution.fenceRefused = () => ownerAttemptFenceRefused(ownerAttempt)
              closingPreparation = closing
              const recoveryScope = await ownedRecoveryScope(
                environment.source().executor,
                binding,
                reads,
                signal,
              )
              const recoveryEnvironment = scopedRecoveryEnvironment(
                environment.recovery,
                recoveryScope,
              )
              await assertRetirementDrained(reads)
              assertChoice(await reads.checkpoints())
              assertSafety(await reads.control(source.key.incarnation))
              const current = await readRecoverySource(reads, groupID)
              matchSource(current, drainedSource)
              const lifetime = await reads.lifetime()
              if (lifetime === null || lifetime.latestIncarnation !== source.key.incarnation)
                throw new GroupStateConflictError('Registry switch incarnation moved')
              const manual =
                authorisationID === undefined
                  ? null
                  : manualRecoveryAttempt(await reads.checkpoints(), source.key, authorisationID)
              if (manual !== null && manual.stage !== 'authorised')
                throw new GroupStateConflictError('Manual recovery already completed')
              const record = confirmedRecord(
                manual === null
                  ? (await reads.control(source.key.incarnation)).rejoin
                  : manual.attempt,
                rejoinID,
              )
              const savedCandidate = managedCandidates
                .get(environment.source().executor)
                ?.get(input.id)
              if (
                savedCandidate === undefined ||
                (!sameStoredValue(savedCandidate.binding, binding) &&
                  !sameStoredValue(savedCandidate.retryBinding, binding)) ||
                !sameStoredValue(savedCandidate.record, record)
              )
                throw new GroupStateConflictError('Recovery candidate record moved')
              const restoredCandidate = await restoreRecordInScope({
                record,
                reads,
                source: current,
                scope: recoveryScope,
                environment: recoveryEnvironment,
                cold: environment.cold,
              })
              const captured = await relinquishSend(restoredCandidate)
              recoveryScope.assertLive()
              const capturedState = capturedRecord(captured, destination, 1)
              const candidate =
                'format' in record
                  ? recoveryScope.protect(
                      await recoveryScope.call(() =>
                        restoreCaptured(environment.cold, capturedState),
                      ),
                    )
                  : restoredCandidate
              if (cursor.epoch !== Number(candidate.epoch))
                throw new RegistryResyncRefusedError({ reason: 'tuple' })
              if ('format' in record) {
                if (manual !== null && record.target.groupInfoEpoch < (manual.epochFloor ?? 0))
                  throw new RecoveryTargetBehindError('Manual recovery capture is target-behind')
                const snapshot = await reads.control(source.key.incarnation)
                const floor = effectiveRecoveryEpochFloor(snapshot, {
                  id: record.id,
                  source: source.key,
                })
                if (record.forkRecovery !== undefined) {
                  const attempt = snapshot.forkRecoveryAttempt
                  const captured = decodeCapturedRecoveryCandidate(
                    record.candidate,
                    await recoveryRecordKey(reads, record),
                  )
                  if (
                    attempt == null ||
                    attempt.id !== record.id ||
                    !sameStoredValue(attempt.forkRecovery, record.forkRecovery) ||
                    !(await checkForkRecoveryCaptureInReads(
                      reads,
                      attempt,
                      {
                        sealed: captured.attestedReply,
                        requestID: captured.requestID,
                        requestKey: record.requestKey,
                        epochFloor: floor,
                      },
                      recoveryEnvironment,
                    ))
                  )
                    throw new RecoveryTargetBehindError('Fork recovery capture is target-behind')
                } else if (
                  authorisationID === undefined &&
                  record.target.groupInfoEpoch < Math.max(floor ?? 0, current.identity?.epoch ?? 0)
                )
                  throw new RecoveryTargetBehindError('Recovery capture is target-behind')
              }
              if ('format' in record && record.switchMutationID !== write.mutationID)
                throw new RegistryResyncRefusedError({ reason: 'tuple' })
              await verifyRegistryResync({
                requestKey: await recoveryRecordKey(reads, record),
                source: current,
                candidate,
                record,
                proof,
                authorisationID,
                options: recoveryEnvironment.options,
              })
              recoveryScope.assertLive()
              // Spent admission is independent of provider CAS and candidate epoch ordering.
              if (
                current.trust.spentEpochAuthenticators.some((spent) =>
                  sameStoredValue(spent, candidate.state.keySchedule.epochAuthenticator),
                )
              )
                throw new GroupStateConflictError('Epoch authenticator already spent')
              await validateRegistryHandle({
                handle: candidate,
                key: destination,
                trust: current.trust,
                environment: environment.recovery,
                ownerDID: environment.ownerDID,
              })
              const reserved = await reserveFromBytes(
                { ...environment.cold, restore: async () => candidate },
                { ...capturedState, senderHWM: 0 },
                0,
              )
              const state = {
                ...destination,
                version: 1,
                deleted: false as const,
                terminal: candidate.state.groupActiveState.kind === 'removedFromGroup',
                epoch: Number(candidate.epoch),
                epochAuthenticator: Uint8Array.from(candidate.state.keySchedule.epochAuthenticator),
                state: reserved.state,
                credential: captured.credential,
                ledger: captured.ledgerTokens,
                senderHWM: reserved.senderHWM,
              }
              const trust = await recoveryTrustFor(candidate, destination, current.trust)
              assertSafety(await reads.control(source.key.incarnation))
              const anchor = {
                anchor: {
                  epoch: Number(candidate.epoch),
                  secret: await candidate.exportSecret({
                    label: APP_TOPIC_LABEL,
                    context: new Uint8Array(),
                    length: 32,
                  }),
                },
              }
              const nextLifetime = {
                ...lifetime,
                latestIncarnation: destination.incarnation,
                activeIncarnation: destination.incarnation,
                revision: lifetime.revision + 1,
                mutationID: write.mutationID,
                restorePending: false,
              }
              // Only deterministic inputs survive rollback. Private rows are read anew under G.
              const inheritedRetryPlan = retirementPlans.get(planKey)
              const retry = inheritedRetryPlan ?? {
                source: { ...source.key },
                at: Date.now(),
                outcomeID: crypto.randomUUID(),
                guardsDigest: await retirementGuards(reads, source.key),
              }
              const retirement = await prepareIncarnationRetirement(reads, {
                source: source.key,
                nextIncarnation: destination.incarnation,
                ...(authorisationID === undefined
                  ? { switchedRejoinID: rejoinID }
                  : { manualRejoinID: rejoinID }),
                abandonedAttempts: [
                  ...new Set(
                    (await reads.checkpoints()).flatMap((row) =>
                      row.kind === 'manual-recovery' &&
                      sameStoredValue(row.key, source.key) &&
                      row.value.stage === 'authorised' &&
                      row.value.attempt !== null &&
                      row.value.attempt.id !== rejoinID
                        ? [row.value.attempt.id]
                        : [],
                    ),
                  ),
                ],
                mutationID: write.mutationID,
                at: retry.at,
                outcomeID: retry.outcomeID,
              })
              const prepared = {
                expected: {
                  revision: lifetime.revision,
                  activeIncarnation: lifetime.activeIncarnation,
                },
                value: {
                  current,
                  nextLifetime,
                  retirement,
                  abandonment: await branchAbandonmentPreparer(reads, {
                    scope: recoveryScope,
                    source: current,
                    environment: recoveryEnvironment,
                  })({
                    source: source.key,
                    destination,
                    mutationID: write.mutationID,
                    record,
                  }),
                  branchFacts: await reads.checkpoints(),
                  manual,
                  recoveryEpochFloor: (await reads.control(source.key.incarnation))
                    .recoveryEpochFloor,
                  lifetime,
                  record,
                  state,
                  reservation:
                    reserved.reservation === null
                      ? null
                      : { ...reserved.reservation, envelope: reservationEnvelope(state) },
                  trust,
                  anchor,
                  checkpoint: await prepareCheckpointInstallation({
                    key: destination,
                    handle: candidate,
                    mutationID: write.mutationID,
                    stateVersion: state.version,
                    previousFact:
                      currentCheckpointFact(await reads.checkpoints())?.canonical ?? null,
                  }),
                },
              }
              const frozen = await closing.freeze({
                source: source.key,
                reason: 'switch',
                prepared,
                domain: await retirementDomain(reads, nextLifetime, [state]),
              })
              retryPlan = retry
              createdRetryPlan = inheritedRetryPlan === undefined ? retry : undefined
              savedCandidate.retry = false
              frozenClosing = (frozen as typeof frozen & { closing: ClosingMutation }).closing
              onClosingSubmit(frozenClosing, () => attempt.close(write.mutationID))
              afterClosingRelease(frozenClosing, () => attempt.cleanup())
              return frozen
            },
            async (stores, prepared) => {
              stores.tx.onWriteOutcome(() => {
                if (stores.tx.writeOutcome(groupID).kind === 'ambiguous') execution.lease?.release()
              })
              if (execution.submit !== undefined) stores.tx.onSubmit(execution.submit)
              if (unadmittedVersion !== undefined)
                stores.tx.onSubmit({
                  validate(context) {
                    if (context.startVersion(groupID) !== unadmittedVersion)
                      throw new RegistrySourceMovedError(
                        'Unadmitted switch source changed before submission',
                      )
                  },
                })
              assertChoice(await stores.checkpoints.list())
              assertSafety(await stores.incarnation(source.key.incarnation).control.load())
              const lifetime = await stores.lifetime.load()
              const metadata = await stores.incarnation(source.key.incarnation).state.loadMetadata()
              const trust = await stores.trust.load()
              if (
                lifetime === null ||
                metadata === null ||
                metadata.deleted ||
                trust === null ||
                lifetime.activeIncarnation !== source.key.incarnation ||
                lifetime.latestIncarnation !== source.key.incarnation
              )
                throw new GroupStateConflictError('Registry switch source moved in work')
              const current = {
                key: { groupID, incarnation: lifetime.activeIncarnation },
                stateVersion: metadata.version,
                identity: trust.installed,
                lifetimeRevision: lifetime.revision,
                trust,
                trustDigest: recoveryTrustDigest(trust),
              }
              matchSource(current, prepared.current)
              matchSource(current, drainedSource)
              if (!sameStoredValue(lifetime, prepared.lifetime))
                throw new GroupStateConflictError('Registry switch lifetime changed in work')
              const manual =
                authorisationID === undefined
                  ? null
                  : manualRecoveryAttempt(
                      await stores.checkpoints.list(),
                      source.key,
                      authorisationID,
                    )
              if (!sameStoredValue(manual, prepared.manual))
                throw new GroupStateConflictError('Manual authorisation moved')
              const record = confirmedRecord(
                manual === null
                  ? (await stores.incarnation(source.key.incarnation).control.load()).rejoin
                  : manual.attempt,
                rejoinID,
              )
              if (!sameStoredValue(record, prepared.record))
                throw new GroupStateConflictError('Registry switch confirmed record moved')
              assertSafety(await stores.incarnation(source.key.incarnation).control.load())
              stores.tx.onRollback(() => settle('rolled-back'))
              hooked = true
              await retireIncarnation(stores, prepared.retirement)
              if (manual !== null && 'format' in record)
                await saveManualRecovery(stores, {
                  ...manual,
                  stage: 'completed',
                  destination,
                  mutationID: write.mutationID,
                  attempt: { ...record, stage: 'adopted', destinationKey: destination },
                })
              await stores.lifetime.save(prepared.nextLifetime)
              const rows = stores.incarnation(destination.incarnation)
              await rows.state.save(prepared.state)
              await stores.trust.save(prepared.trust)
              await clearGroupCondition(stores.checkpoints, source.key)
              if (prepared.abandonment !== null)
                await writeBranchAbandonment(
                  stores.checkpoints,
                  prepared.abandonment,
                  prepared.branchFacts,
                )
              await stores.checkpoints.put(prepared.checkpoint)
              if (!prepared.state.terminal)
                await stores.checkpoints.put({
                  kind: 'publication',
                  id: `publication:${prepared.checkpoint.id}`,
                  key: destination,
                  factID: prepared.checkpoint.id,
                  frame: null,
                  publishID: null,
                  accepted: false,
                  nextHeartbeatAt: null,
                })
              await rows.control.apply(
                { cursor, recoveryEpochFloor: prepared.recoveryEpochFloor },
                write.mutationID,
              )
              await rows.anchor.save(prepared.anchor)
              return { key: destination, reservation: prepared.reservation }
            },
          )
          if (frozenClosing === undefined)
            throw new GroupStateConflictError('Missing frozen switch')
          return { result, closing: frozenClosing }
        } catch (error) {
          // Host submission hooks may throw the preparation loop's retry error too.
          if (!(error instanceof RetirementWorkChangedError) || fenceRefused()) throw error
          stopObservation()
        }
      }
    } catch (error) {
      // Outcome hooks own ambiguous settlement; a rejected host call does not prove rollback.
      if (!(hooked && error instanceof StorageOutcomeUnknownError)) settle('rolled-back')
      if (fenceRefused()) {
        // Phase-1 refusal proves this attempt was never submitted.
        let discarded = false
        try {
          closingPreparation?.discard(write.mutationID)
          discarded = true
        } catch (conflict) {
          discarded =
            conflict instanceof GroupStateConflictError &&
            conflict.message === CLOSING_DISCARD_SUPERSEDED
          try {
            if (error instanceof Error && error.cause === undefined) error.cause = conflict
          } catch {
            // Frozen host errors must preserve the original refusal.
          }
        }
        if (
          discarded &&
          createdRetryPlan !== undefined &&
          retirementPlans.get(planKey) === createdRetryPlan
        )
          retirementPlans.delete(planKey)
      }
      throw error
    } finally {
      stopDrainObservation()
    }
  }
  const switchResults = new WeakMap<
    ClosingMutation,
    { key: GroupKey; reservation: Reservation | null }
  >()
  return {
    configure(executor: SourceExecutor) {
      replayEnvironments.set(executor, environment.cold)
      registerRecoveryEntryRunner(
        executor,
        async (origin, _command, args, signal, execution) => {
          const [candidate, input] = args as RecoveryCommands['recovery.switch.prepare']['input']
          const unadmittedVersion =
            execution.drainSource !== undefined && execution.submit === undefined
              ? capability.writeVersion(origin.key.groupID)
              : undefined
          const lease = await executor.quiesce(origin.key, input.write.mutationID, {
            owner: execution,
          })
          execution.lease = lease
          try {
            if (execution.drainSource !== undefined) {
              const current = await capability.read(origin.key.groupID, (reads) =>
                readRecoverySource(reads, origin.key.groupID),
              )
              // Admitted submit tokens fence refreshed progress; unadmitted restarts remain strict.
              matchSource(
                current,
                execution.submit === undefined
                  ? input.source
                  : {
                      ...input.source,
                      stateVersion: current.stateVersion,
                      lifetimeRevision: current.lifetimeRevision,
                    },
              )
              input.source = current
            }
            const prepared = await switchOwned(
              candidate,
              input,
              origin,
              signal,
              execution,
              unadmittedVersion,
            )
            switchResults.set(prepared.closing, prepared.result)
            lease.release()
            return prepared.closing as never
          } catch (error) {
            lease.release()
            throw error
          }
        },
        ['recovery.switch.prepare'],
      )
    },
    switchIncarnation,
    dispose() {
      disposed = true
      retirementPlans.clear()
      stopClosure()
      for (const unsubscribe of planObservers.values()) unsubscribe()
      planObservers.clear()
    },
  }
}
