import {
  checkpointAuthHash,
  createNobleCryptoProvider,
  decodeEpochCheckpoint,
  decodeEpochRosterFact,
  encodeEpochRosterFact,
  verifyCheckpointPair,
  verifyRecoveryLineage,
  verifyRecoveryPublicGroupInfo,
} from '@kumiai/mls'
import {
  type AcceptedRejoinSettlement,
  type AppDrainExemption,
  type AppDrainNotice,
  type AppDrainSkipParams,
  AppDrainUnknownExtentError,
  type BranchAbandonedEvent,
  type CapturedRecapture,
  type CapturedRejoinRecord,
  type CheckpointRecord,
  type ControlChanges,
  type ControlSnapshot,
  controlSafetyHeld,
  type EvictionReport,
  type ForkRecoveryAttempt,
  type ForkRecoveryAuthorisation,
  type GroupKey,
  isHardControlHold,
  type ManualRecoveryRecord,
  type RecoveryReconciliation,
  type StoredRejoinRecord,
} from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import {
  type CiphersuiteName,
  decode,
  getCiphersuiteImpl,
  mlsMessageDecoder,
  wireformats,
} from 'ts-mls'

import { provenCheckpointFacts } from '../checkpoint-store.js'
import type { EntryCapability, EntryReads } from '../entry-capability.js'
import { entryReadsAttempt } from '../entry-capability.js'
import {
  createManualRecoveryStore,
  hasActiveManualRecovery,
  type ManualRecoveryStore,
  manualRecoveryAttempt,
} from '../manual-recovery.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import { encodeStoredValue, isStoredOpenFailure } from '../persistence-codec.js'
import {
  GroupStateConflictError,
  GroupStateUncertainError,
  GroupUnavailableError,
  RegistryResyncRefusedError,
} from '../persistence-errors.js'
import type { GroupPersistence, GroupTransaction } from '../persistence-types.js'
import { authenticateRecoveryReply, reconcileRecoveryCaptureInScope } from '../recovery.js'
import { RecoveryCandidateError } from '../recovery-codec.js'
import { recoveryCompletionContexts } from '../recovery-completion-context.js'
import {
  borrowRecoveryRequest,
  recoveryRecordKey,
  recoveryReplyKey,
  releaseRecoveryRequest,
} from '../recovery-request-keys.js'
import type { RecoveryTarget } from '../safety.js'
import { readRetainedTrust } from './safety.js'
import { readRecoverySource } from './source.js'
import { readSourceMetadata } from './source-command-runtime.js'
import { sourceCryptoScope } from './source-crypto-commands.js'
import { registrySourceExecutor } from './source-executor.js'
import type { SourceBinding } from './source-executor-types.js'
import {
  copyRecoveryInput,
  ownedRecoveryScope,
  type RecoveryCommands,
  type RecoveryEntryCommand,
  registerRecoveryEntryRunner,
  scopedRecoveryEnvironment,
} from './source-recovery-commands.js'
import { recoveryTrustInputs } from './trust.js'
import type { GroupHandleRegistry } from './types.js'
import type { RecoveryEnvironment } from './validation.js'

export type RecoverySwitchResolution =
  | { kind: 'committed'; destination: GroupKey }
  | { kind: 'rolled-back' | 'pending' }
export type RegistryRecoveryCoordinator = {
  sourceDrainExemption(report: EvictionReport): Promise<AppDrainExemption | undefined>
  skipSourceDrain(
    report: EvictionReport | null,
    options?: AppDrainSkipParams,
    authorisationID?: string,
  ): Promise<void>
  listAppDrainNotices(groupID: string): Promise<Array<AppDrainNotice>>
  ackAppDrainNotice(groupID: string, id: string): Promise<void>
  prepareBranchAbandonment(params: {
    source: GroupKey
    destination: GroupKey
    mutationID: string
  }): Promise<BranchAbandonedEvent | null>
  manualStore(
    key: GroupKey,
    resolveTarget?: (id: string) => Promise<RecoveryTarget>,
  ): ManualRecoveryStore
  runManual(record: ManualRecoveryRecord): Promise<GroupKey>

  settleForkRecoveryCapture(
    params: { record: CapturedRejoinRecord; reply: CapturedRecapture },
    environment: RecoveryEnvironment,
  ): Promise<RecoveryReconciliation>
  authoriseForkRecovery(
    key: GroupKey,
    reply: CapturedRecapture,
    noticeID: string,
    environment: RecoveryEnvironment,
  ): Promise<ForkRecoveryAuthorisation | null>
  checkForkRecoveryCapture(
    params: { attempt: ForkRecoveryAttempt; reply: CapturedRecapture },
    environment: RecoveryEnvironment,
  ): Promise<boolean>
  readRecoveryRecord(key: GroupKey, authorisationID?: string): Promise<StoredRejoinRecord | null>
  assignSwitchID(record: CapturedRejoinRecord): Promise<void>
  resolveRecoverySwitch(record: CapturedRejoinRecord): Promise<RecoverySwitchResolution>
}
type ManualRunner = (record: ManualRecoveryRecord) => Promise<GroupKey>
const manualRunners = new WeakMap<GroupHandleRegistry, Map<string, ManualRunner>>()
export function bindRegistryManualRunner(
  registry: GroupHandleRegistry,
  groupID: string,
  runner: ManualRunner,
): () => void {
  const runners = manualRunners.get(registry) ?? new Map<string, ManualRunner>()
  runners.set(groupID, runner)
  manualRunners.set(registry, runners)
  return () => {
    if (runners.get(groupID) === runner) runners.delete(groupID)
  }
}
type BoundRecoveryEntry = <T extends RecoveryEntryCommand>(
  binding: SourceBinding,
  command: T,
  input: RecoveryCommands[T]['input'],
) => Promise<RecoveryCommands[T]['output']>
const boundRecoveryEntries = new WeakMap<GroupHandleRegistry, BoundRecoveryEntry>()
export function executeBoundRecoveryEntry<T extends RecoveryEntryCommand>(
  registry: GroupHandleRegistry,
  binding: SourceBinding,
  command: T,
  input: RecoveryCommands[T]['input'],
): Promise<RecoveryCommands[T]['output']> {
  const execute = boundRecoveryEntries.get(registry)
  if (execute === undefined) throw new TypeError('Registered recovery coordinator required')
  return execute(binding, command, input)
}
const recoveryConfigurations = new WeakMap<GroupHandleRegistry, () => void>()
export function configureRegistryRecoveryCommands(registry: GroupHandleRegistry): void {
  const configure = recoveryConfigurations.get(registry)
  if (configure === undefined) throw new GroupStateConflictError('Missing recovery configuration')
  configure()
}
const coordinators = new WeakMap<GroupHandleRegistry, RegistryRecoveryCoordinator>()
export function registryRecoveryCoordinator(
  registry: GroupHandleRegistry,
): RegistryRecoveryCoordinator {
  const capability = coordinators.get(registry)
  if (capability === undefined) throw new TypeError('Registered recovery coordinator required')
  return capability
}
export function bindRegistryRecoveryCoordinator<TTx extends GroupTransaction>(params: {
  registry: GroupHandleRegistry
  entry: EntryCapability<TTx>
  persistence: GroupPersistence<TTx>
}): void {
  const { entry, persistence } = params
  const coordinator: RegistryRecoveryCoordinator = {
    sourceDrainExemption: async (report) =>
      (
        await entry.read(report.key.groupID, (reads) =>
          reads.appDrainExemptions(report.key.incarnation),
        )
      ).find((row) => row.transition === report.transition && row.scope.kind === 'source'),
    async skipSourceDrain(report, options, authorisationID) {
      const selected = options ?? {}
      entry.assertRoot()
      if (report === null) throw new GroupStateConflictError('No app drain pending')
      if (selected.topics?.length) throw new TypeError('Unknown or stale app drain topic')
      if (!selected.unknownExtent) throw new AppDrainUnknownExtentError()
      await entry.run(
        { groupID: report.key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => {
          const lifetime = await reads.lifetime()
          if (lifetime?.activeIncarnation !== report.key.incarnation)
            throw new GroupStateConflictError('App drain source moved')
          if (lifetime.restorePending)
            throw new GroupUnavailableError({ reason: 'restore-pending' })
          const manual =
            authorisationID === undefined
              ? null
              : manualRecoveryAttempt(await reads.checkpoints(), report.key, authorisationID)
          if (manual !== null && manual.stage !== 'authorised')
            throw new GroupStateConflictError('Manual recovery source moved')
          const record =
            manual === null ? (await reads.control(report.key.incarnation)).rejoin : manual.attempt
          if (
            record === null ||
            !('format' in record) ||
            record.stage !== 'confirmed' ||
            record.switchMutationID !== report.transition
          )
            throw new GroupStateConflictError('App drain switch moved')
          return {
            expected: {
              revision: lifetime.revision,
              activeIncarnation: lifetime.activeIncarnation,
            },
            value: report,
          }
        },
        async (stores) => {
          const pending = stores.incarnation(report.key.incarnation).pending
          const existing = await pending.exemptions(report.key)
          if (
            existing.some(
              (row) => row.transition === report.transition && row.scope.kind === 'source',
            )
          )
            return
          await pending.abandon({
            exemption: {
              id: crypto.randomUUID(),
              key: { ...report.key },
              transition: report.transition,
              scope: { kind: 'source', key: { ...report.key } },
              cause: authorisationID === undefined ? 'skip' : 'manual-recovery',
              at: Date.now(),
            },
          })
        },
      )
    },
    listAppDrainNotices: (groupID) => persistence.listAppDrainNotices(groupID),
    ackAppDrainNotice: (groupID, id) => persistence.ackAppDrainNotice(groupID, id),
    async prepareBranchAbandonment(input) {
      entry.assertRoot()
      const source = registrySourceExecutor(params.registry)
      const binding = await source.control.admit(input.source, 'recovery')
      return (
        await source.executor.execute({ binding, command: 'recovery.abandonment', input: [input] })
      ).value
    },
    manualStore: (key, resolveTarget) =>
      createManualRecoveryStore({ registry: params.registry, persistence, key, resolveTarget }),
    async runManual(input) {
      const record = copyStoredValue(input)
      const saved = await entry.read(record.source.groupID, async (reads) => {
        const saved = manualRecoveryAttempt(await reads.checkpoints(), record.source, record.id)
        if (
          !sameStoredValue(saved.choice, record.choice) ||
          !sameStoredValue(saved.source, record.source)
        )
          throw new GroupStateConflictError('Manual authorisation moved')
        const lifetime = await reads.lifetime()
        if (
          saved.stage === 'authorised' &&
          lifetime?.activeIncarnation !== record.source.incarnation
        )
          throw new GroupStateConflictError('Manual recovery source moved')
        return saved
      })
      if (saved.attempt?.stage === 'refused')
        throw new RegistryResyncRefusedError({ reason: 'unaccepted' })
      if (saved.stage === 'completed' && saved.destination !== null) return saved.destination
      const runner = manualRunners.get(params.registry)?.get(saved.source.groupID)
      if (runner === undefined)
        throw new GroupStateConflictError('Registered recovery peer required')
      return await runner(saved)
    },
    async settleForkRecoveryCapture({ record, reply }, rawEnvironment) {
      const key = record.source.key
      const mutationID = crypto.randomUUID()
      return entry.run<
        { result: RecoveryReconciliation; changes: ControlChanges | null },
        RecoveryReconciliation
      >(
        { groupID: key.groupID, mutationID },
        async (reads) => {
          const environment = await recoveryEnvironmentInReads(reads, key, rawEnvironment)
          const snapshot = await reads.control(key.incarnation)
          const attempt = snapshot.forkRecoveryAttempt
          if (
            record.forkRecovery === undefined ||
            !sameStoredValue(snapshot.rejoin, record) ||
            attempt == null ||
            attempt.id !== record.id ||
            !sameStoredValue(attempt.forkRecovery, record.forkRecovery) ||
            !(await checkForkRecoveryCaptureInReads(reads, attempt, reply, environment))
          )
            return {
              expected: await reads.lifetime(),
              value: { result: { kind: 'retry', reason: 'target-behind' }, changes: null },
            }
          const result = await reconcileRecoveryCaptureInScope({
            source: await readRecoverySource(reads, key.groupID),
            target: record.target,
            record,
            requestKey: await recoveryRecordKey(reads, record),
            reply: {
              ...reply,
              requestKey: await recoveryReplyKey(reads, key, reply),
              epochFloor: attempt.forkRecovery.splitEpoch,
            },
            environment: {
              ...environment,
              accept: async () => {
                throw new Error('Capture settlement cannot install')
              },
            },
          })
          if (result.kind !== 'accepted' && result.kind !== 'unapplied-later')
            return { expected: await reads.lifetime(), value: { result, changes: null } }
          const accepted =
            result.kind === 'accepted' || record.stage === 'confirmed' || record.stage === 'adopted'
          const common = {
            id: record.id,
            origin: { sourceKey: key, target: record.target, searchFrom: record.searchFrom },
            ledgerBefore: record.ledgerBefore,
          }
          const settlement: AcceptedRejoinSettlement = accepted
            ? {
                ...common,
                kind: 'accepted-unadoptable',
                digest: record.digest,
                payloadDigest: record.payloadDigest,
                epochAfter: record.epochAfter,
                acceptedEpoch: result.kind === 'unapplied-later' ? record.epochAfter : result.epoch,
                leafDigest: result.leafDigest,
              }
            : { ...common, kind: 'not-accepted', epoch: result.epoch }
          return {
            expected: await reads.lifetime(),
            value: { result, changes: { deleteRejoin: true, putSettledRejoins: [settlement] } },
          }
        },
        async (stores, { result, changes }) => {
          if (changes === null) return result
          const control = stores.incarnation(key.incarnation).control
          if (!sameStoredValue((await control.load()).rejoin, record))
            throw new GroupStateConflictError('Fork recovery moved during settlement')
          recoveryCompletionContexts.set(stores.tx, {
            key,
            changes,
            forkRecovery: { attempt: null },
          })
          try {
            await control.apply(changes, mutationID)
          } finally {
            recoveryCompletionContexts.delete(stores.tx)
          }
          return result
        },
      )
    },
    checkForkRecoveryCapture: ({ attempt, reply }, environment) =>
      entry.read(attempt.source.groupID, async (reads) => {
        const control = await reads.control(attempt.source.incarnation)
        return (
          sameStoredValue(control.forkRecoveryAttempt, attempt) &&
          (await checkForkRecoveryCaptureInReads(reads, attempt, reply, environment))
        )
      }),
    async authoriseForkRecovery(key, input, noticeID, rawEnvironment) {
      const reply = copyStoredValue(input)
      const bound = environmentBindings.get(rawEnvironment)
      let borrowed: Uint8Array | undefined
      const mutationID = crypto.randomUUID()
      let refused: ForkRecoveryRefused | undefined
      const refuse = (options?: ErrorOptions): ForkRecoveryRefused => {
        refused = new ForkRecoveryRefused(
          options === undefined ? undefined : 'Recovery request refused',
          options,
        )
        return refused
      }
      try {
        const saved = await entry.read(key.groupID, async (reads) => {
          const current = (await reads.control(key.incarnation)).rejoin
          return (
            current ??
            (key.incarnation > 1 ? (await reads.control(key.incarnation - 1)).rejoin : null)
          )
        })
        if (
          saved !== null &&
          'format' in saved &&
          (saved.stage === 'confirmed' || saved.stage === 'adopted') &&
          saved.switchMutationID !== null
        ) {
          const resolved = await coordinator.resolveRecoverySwitch(saved)
          if (
            resolved.kind === 'pending' ||
            (resolved.kind === 'committed' && !sameStoredValue(resolved.destination, key))
          )
            return null
        }
        return await entry.run<
          {
            attempt: ForkRecoveryAttempt
            record: CapturedRejoinRecord | null
            snapshot: ControlSnapshot
            sourceSnapshot: ControlSnapshot
            existing: boolean
          },
          ForkRecoveryAuthorisation
        >(
          { groupID: key.groupID, mutationID },
          async (reads) => {
            const environment = await recoveryEnvironmentInReads(reads, key, rawEnvironment)
            if (bound === undefined)
              throw new GroupStateConflictError('Recovery source binding required')
            try {
              borrowed = await borrowRecoveryRequest(
                reads,
                bound.binding,
                reply.requestID,
                reply.requestKey,
                bound.executor,
              )
            } catch (error) {
              if (error instanceof RecoveryCandidateError && !isStoredOpenFailure(error))
                throw refuse({ cause: error })
              throw error
            }
            reply.requestKey = borrowed
            const lifetime = await reads.lifetime()
            if (lifetime?.activeIncarnation !== key.incarnation) throw refuse()
            const control = await reads.control(key.incarnation)
            if (hasActiveManualRecovery(await reads.checkpoints(), key)) throw refuse()
            if (controlSafetyHeld(control) !== null || isHardControlHold(control.controlHold))
              throw refuse()
            if (control.forkRecoveryAttempt != null) {
              if (
                !(await checkForkRecoveryCaptureInReads(
                  reads,
                  control.forkRecoveryAttempt,
                  reply,
                  environment,
                ))
              )
                throw refuse()
              return {
                expected: lifetime,
                value: {
                  attempt: control.forkRecoveryAttempt,
                  record: null,
                  snapshot: control,
                  sourceSnapshot: control,
                  existing: true,
                },
              }
            }
            const source = await readRecoverySource(reads, key.groupID)
            const verified = await authenticateRecoveryReply({
              ...reply,
              requestKey: await recoveryReplyKey(reads, key, reply),
              trust: source.trust,
              options: environment.options,
            })
            if (
              verified?.version !== 3 ||
              verified.responderKeyHash === undefined ||
              verified.lineage === undefined
            )
              throw refuse()
            const records = await reads.checkpoints()
            const notice = records.find((row) => row.kind === 'notice' && row.id === noticeID)
            if (notice?.kind !== 'notice' || notice.notice.closedAt !== null) throw refuse()
            const frame = verified.lineage
              .map(decodeEpochCheckpoint)
              .find(({ body }) => body.epoch === notice.notice.splitEpoch)
            if (frame === undefined) throw refuse()
            const id = crypto.randomUUID()
            const authorisation: ForkRecoveryAuthorisation = {
              attemptID: id,
              noticeID,
              splitEpoch: notice.notice.splitEpoch,
              otherAuthHash: frame.body.authHash,
              responderKeyHash: verified.responderKeyHash,
              source: { ...key },
              evidence: encodeStoredValue({
                sealed: reply.sealed,
                requestID: reply.requestID,
                requestKey: reply.requestKey,
              }),
            }
            const attempt = { id, source: { ...key }, forkRecovery: authorisation }
            if (!(await checkForkRecoveryCaptureInReads(reads, attempt, reply, environment)))
              throw refuse()
            let record = control.rejoin
            let sourceSnapshot = control
            if (record === null && key.incarnation > 1) {
              const previous = await reads.control(key.incarnation - 1)
              if (
                previous.rejoin?.stage === 'adopted' &&
                'format' in previous.rejoin &&
                sameStoredValue(previous.rejoin.destinationKey, key)
              ) {
                record = previous.rejoin
                sourceSnapshot = previous
              }
            }
            if (
              record !== null &&
              (!('format' in record) ||
                record.forkRecovery !== undefined ||
                record.trigger !== 'automatic')
            )
              throw refuse()
            if (record !== null && 'format' in record && record.stage === 'adopted') {
              const destination = record.destinationKey
              const metadata =
                destination === null ? null : await reads.metadata(destination.incarnation)
              if (
                record.switchMutationID === null ||
                destination === null ||
                !sameStoredValue(destination, key) ||
                !sameStoredValue(metadata?.initialIdentity, record.candidateIdentity) ||
                !sameStoredValue(record.candidateIdentity, {
                  ...destination,
                  epoch: record.epochAfter,
                  authenticator: record.candidateIdentity.authenticator,
                }) ||
                !source.trust.spentEpochAuthenticators.some((value) =>
                  sameStoredValue(value, record.candidateIdentity.authenticator),
                )
              )
                throw refuse()
            }
            return {
              expected: lifetime,
              value: {
                attempt,
                record: record as CapturedRejoinRecord | null,
                snapshot: control,
                sourceSnapshot,
                existing: false,
              },
            }
          },
          async (stores, prepared) => {
            if (prepared.existing) return copyStoredValue(prepared.attempt.forkRecovery)
            const control = stores.incarnation(key.incarnation).control
            if (!sameStoredValue(await control.load(), prepared.snapshot))
              throw new GroupStateConflictError('Fork recovery source moved')
            const { record, attempt, sourceSnapshot } = prepared
            const writeID = mutationID
            const settlement: AcceptedRejoinSettlement | null =
              record === null
                ? null
                : {
                    id: record.id,
                    kind: 'superseded-branch',
                    epoch: attempt.forkRecovery.splitEpoch,
                    origin: {
                      sourceKey: record.source.key,
                      target: record.target,
                      searchFrom: record.searchFrom,
                    },
                    ledgerBefore: [
                      ...new Set([
                        ...sourceSnapshot.settledRejoins.flatMap((row) => row.ledgerBefore),
                        ...prepared.snapshot.settledRejoins.flatMap((row) => row.ledgerBefore),
                        ...record.ledgerBefore,
                      ]),
                    ],
                  }
            if (record !== null) {
              const history: Extract<CheckpointRecord, { kind: 'superseded-rejoin' }> = {
                kind: 'superseded-rejoin',
                id: `superseded-rejoin:${record.source.key.incarnation}:${record.id}`,
                key: record.source.key,
                record: copyStoredValue(record),
                authorisation: copyStoredValue(attempt.forkRecovery),
              }
              archives.add(history)
              await stores.checkpoints.put(history)
            }
            const changes = {
              ...(record !== null && sameStoredValue(record.source.key, key)
                ? { deleteRejoin: true as const }
                : {}),
              ...(settlement === null ? {} : { putSettledRejoins: [settlement] }),
            }
            recoveryCompletionContexts.set(stores.tx, {
              key,
              changes,
              forkRecovery: { attempt, ...(record === null ? {} : { supersededID: record.id }) },
            })
            try {
              await control.apply(changes, writeID)
            } finally {
              recoveryCompletionContexts.delete(stores.tx)
            }
            if (record !== null && !sameStoredValue(record.source.key, key)) {
              const changes: ControlChanges = {
                deleteRejoin: true,
                putSettledRejoins: settlement === null ? [] : [settlement],
              }
              recoveryCompletionContexts.set(stores.tx, {
                key: record.source.key,
                changes,
                forkRecovery: { attempt: null, supersededID: record.id },
              })
              try {
                await stores
                  .incarnation(record.source.key.incarnation)
                  .control.apply(changes, writeID)
              } finally {
                recoveryCompletionContexts.delete(stores.tx)
              }
            }
            return copyStoredValue(attempt.forkRecovery)
          },
        )
      } catch (error) {
        if (refused !== undefined && error === refused) return null
        throw error
      } finally {
        if (borrowed !== undefined && bound !== undefined)
          releaseRecoveryRequest(bound.executor, bound.binding, borrowed)
        reply.requestKey.fill(0)
      }
    },
    readRecoveryRecord: (key, authorisationID) =>
      entry.read(key.groupID, (reads) => readRecoveryRecordInReads(reads, key, authorisationID)),
    async assignSwitchID(record) {
      if (record.trigger === 'manual' && record.authorisationID !== null) {
        const control = coordinator
          .manualStore(record.source.key)
          .manualRecoveryControl(record.authorisationID)
        if (
          !sameStoredValue((await control.load()).rejoin, record) ||
          record.stage !== 'confirmed' ||
          record.switchMutationID !== null
        )
          throw new GroupStateConflictError('Confirmed manual recovery moved')
        await control.apply(
          { putRejoin: { ...record, switchMutationID: crypto.randomUUID() } },
          crypto.randomUUID(),
        )
        return
      }
      const mutationID = crypto.randomUUID()
      const switchMutationID = crypto.randomUUID()
      await entry.run(
        { groupID: record.source.key.groupID, mutationID },
        async (reads) => {
          if (
            record.stage !== 'confirmed' ||
            record.trigger !== 'automatic' ||
            record.authorisationID !== null ||
            record.switchMutationID !== null ||
            !sameStoredValue((await reads.control(record.source.key.incarnation)).rejoin, record)
          )
            throw new GroupStateConflictError(
              'Confirmed recovery moved before switch ID assignment',
            )
          const control = await reads.control(record.source.key.incarnation)
          if (hasActiveManualRecovery(await reads.checkpoints(), record.source.key))
            throw new GroupStateConflictError('Manual recovery owns the source')
          if (controlSafetyHeld(control) !== null || isHardControlHold(control.controlHold))
            throw new GroupStateConflictError('Recovery source is held')
          return { expected: await reads.lifetime(), value: null }
        },
        async (stores) => {
          const control = stores.incarnation(record.source.key.incarnation).control
          const snapshot = await control.load()
          if (hasActiveManualRecovery(await stores.checkpoints.list(), record.source.key))
            throw new GroupStateConflictError('Manual recovery owns the source')
          if (controlSafetyHeld(snapshot) !== null || isHardControlHold(snapshot.controlHold))
            throw new GroupStateConflictError('Recovery source is held')
          if (!sameStoredValue(snapshot.rejoin, record))
            throw new GroupStateConflictError(
              'Confirmed recovery moved before switch ID assignment',
            )
          await control.apply({ putRejoin: { ...record, switchMutationID } }, mutationID)
        },
      )
    },
    async resolveRecoverySwitch(record) {
      if (record.switchMutationID === null) return { kind: 'pending' }
      const key = record.source.key
      let proof: 'committed' | 'rolled-back' | undefined
      try {
        proof = await persistence.resolve(key.groupID, record.switchMutationID)
      } catch (error) {
        if (!(error instanceof GroupStateUncertainError)) throw error
      }
      // Read crosses the completion fence even when a later marker hid the saved ID.
      return await entry.read(key.groupID, async (reads) => {
        const bound = resolutionBindings.get(record)
        const saved =
          record.trigger === 'manual' && record.authorisationID !== null
            ? manualRecoveryAttempt(await reads.checkpoints(), key, record.authorisationID).attempt
            : (await reads.control(key.incarnation)).rejoin
        const destination = { groupID: key.groupID, incarnation: key.incarnation + 1 }
        const metadata = await reads.metadata(destination.incarnation)
        const initial = metadata?.initialIdentity ?? null
        if (metadata === null && saved?.stage !== 'adopted') await readSourceMetadata(reads, key)
        const trust =
          saved?.stage === 'confirmed' ? await readRetainedTrust(reads, key) : await reads.trust()
        const authenticator = record.candidateIdentity.authenticator
        const spent =
          trust?.spentEpochAuthenticators.some((value) => sameStoredValue(value, authenticator)) ??
          false
        const installed =
          sameStoredValue(initial, record.candidateIdentity) &&
          sameStoredValue(record.candidateIdentity, {
            ...destination,
            epoch: record.epochAfter,
            authenticator,
          })
        if (
          saved !== null &&
          'format' in saved &&
          sameStoredValue(saved, { ...record, stage: 'adopted', destinationKey: destination }) &&
          installed &&
          spent
        )
          return { kind: 'committed', destination }
        if (bound !== undefined)
          await ownedRecoveryScope(bound.executor, bound.binding, reads, bound.signal)
        if (
          proof !== 'committed' &&
          record.stage === 'confirmed' &&
          sameStoredValue(saved, record) &&
          metadata === null &&
          initial === null &&
          trust !== null &&
          !spent
        )
          return { kind: 'rolled-back' }
        return { kind: 'pending' }
      })
    },
  }
  const resolveSwitch = coordinator.resolveRecoverySwitch
  const resolutionBindings = new WeakMap<
    CapturedRejoinRecord,
    {
      executor: ReturnType<typeof registrySourceExecutor>['executor']
      binding: SourceBinding
      signal: AbortSignal
    }
  >()
  recoveryConfigurations.set(params.registry, () => {
    const source = registrySourceExecutor(params.registry)
    registerRecoveryEntryRunner(
      source.executor,
      async (origin, _command, input, signal) => {
        const [record] = input as RecoveryCommands['recovery.resolveSwitch']['input']
        resolutionBindings.set(record, { executor: source.executor, binding: origin, signal })
        try {
          return (await resolveSwitch(record)) as never
        } finally {
          resolutionBindings.delete(record)
        }
      },
      ['recovery.resolveSwitch'],
    )
  })
  coordinator.resolveRecoverySwitch = async (record) => {
    entry.assertRoot()
    const result = await resolveSwitch(record)
    if (result.kind !== 'rolled-back') return result
    const source = registrySourceExecutor(params.registry)
    const binding = await source.control.admit(record.source.key, 'recovery')
    return (
      await source.executor.execute({ binding, command: 'recovery.resolveSwitch', input: [record] })
    ).value
  }
  const raw = {
    'recovery.authoriseFork': coordinator.authoriseForkRecovery,
    'recovery.checkFork': coordinator.checkForkRecoveryCapture,
    'recovery.settleFork': coordinator.settleForkRecoveryCapture,
  }
  async function execute<T extends RecoveryEntryCommand>(
    command: T,
    supplied: RecoveryCommands[T]['input'],
  ): Promise<RecoveryCommands[T]['output']> {
    entry.assertRoot()
    const input = copyRecoveryInput(command, supplied)
    const source = registrySourceExecutor(params.registry)
    const key =
      command === 'recovery.authoriseFork'
        ? (input as RecoveryCommands['recovery.authoriseFork']['input'])[0]
        : command === 'recovery.checkFork'
          ? (input as RecoveryCommands['recovery.checkFork']['input'])[0].attempt.source
          : (input as RecoveryCommands['recovery.settleFork']['input'])[0].record.source.key
    const binding = await source.control.admit(key, 'recovery')
    return await executeBound(binding, command, input)
  }
  async function executeBound<T extends RecoveryEntryCommand>(
    binding: SourceBinding,
    command: T,
    supplied: RecoveryCommands[T]['input'],
  ): Promise<RecoveryCommands[T]['output']> {
    entry.assertRoot()
    const input = copyRecoveryInput(command, supplied)
    const source = registrySourceExecutor(params.registry)
    registerRecoveryEntryRunner(source.executor, async (origin, command, input, signal) => {
      if (command === 'recovery.resolveSwitch' || command === 'recovery.switch.prepare')
        throw new GroupStateConflictError('Unexpected recovery coordinator command')
      const args = [...input]
      const environment = args.at(-1) as RecoveryEnvironment
      const tagged = { ...environment }
      environmentBindings.set(tagged, { executor: source.executor, binding: origin, signal })
      args[args.length - 1] = tagged
      const run = raw[command as keyof typeof raw] as (
        ...args: Array<unknown>
      ) => Promise<RecoveryCommands[typeof command]['output']>
      return await run(...args)
    })
    return (await source.executor.execute({ binding, command, input })).value
  }
  coordinator.authoriseForkRecovery = (...args) => execute('recovery.authoriseFork', args)
  coordinator.checkForkRecoveryCapture = (...args) => execute('recovery.checkFork', args)
  coordinator.settleForkRecoveryCapture = (...args) => execute('recovery.settleFork', args)
  boundRecoveryEntries.set(params.registry, executeBound)
  coordinators.set(params.registry, coordinator)
}

export async function readRecoveryRecordInReads(
  reads: EntryReads,
  key: GroupKey,
  authorisationID?: string,
): Promise<StoredRejoinRecord | null> {
  return copyStoredValue(
    authorisationID === undefined
      ? (await reads.control(key.incarnation)).rejoin
      : manualRecoveryAttempt(await reads.checkpoints(), key, authorisationID).attempt,
  )
}

const archives = new WeakSet<CheckpointRecord>()
export function supersededRejoinPrepared(record: CheckpointRecord): boolean {
  return archives.has(record)
}
class ForkRecoveryRefused extends Error {}

export async function checkForkRecoveryCaptureInReads(
  reads: EntryReads,
  attempt: ForkRecoveryAttempt,
  reply: CapturedRecapture,
  rawEnvironment: RecoveryEnvironment,
  requestKey?: Uint8Array,
): Promise<boolean> {
  const environment = await recoveryEnvironmentInReads(reads, attempt.source, rawEnvironment)
  const authority = attempt.forkRecovery
  if (attempt.id !== authority.attemptID || !sameStoredValue(attempt.source, authority.source))
    return false
  const lifetime = await reads.lifetime()
  if (lifetime?.activeIncarnation !== attempt.source.incarnation) return false
  const control = await reads.control(attempt.source.incarnation)
  if (controlSafetyHeld(control) !== null || isHardControlHold(control.controlHold)) return false
  const source = await readRecoverySource(reads, attempt.source.groupID)
  const captured = await authenticateRecoveryReply({
    ...reply,
    requestKey: requestKey ?? (await recoveryReplyKey(reads, attempt.source, reply)),
    trust: source.trust,
    options: environment.options,
  })
  if (
    captured?.version !== 3 ||
    captured.lineage === undefined ||
    captured.responderKeyHash !== authority.responderKeyHash
  )
    return false
  const info = decode(mlsMessageDecoder, captured.groupInfo)
  if (info?.wireformat !== wireformats.mls_group_info) return false
  const suite = await getCiphersuiteImpl(
    source.trust.ciphersuiteName as CiphersuiteName,
    environment.options.cryptoProvider ??
      createNobleCryptoProvider({ crypto: environment.options.crypto }),
  )
  if (!(await verifyRecoveryPublicGroupInfo(info, suite))) return false
  const epoch = Number(info.groupInfo.groupContext.epoch)
  if (!Number.isSafeInteger(epoch) || epoch < authority.splitEpoch) return false
  const records = await reads.checkpoints()
  const facts = provenCheckpointFacts(records, attempt.source.groupID)
    .sort((a, b) => b.key.incarnation - a.key.incarnation)
    .map((row) => ({ row, fact: decodeEpochRosterFact(row.canonical) }))
  const local = facts.find(({ fact }) => fact.epoch === authority.splitEpoch)
  const prior = facts.find(({ fact }) => fact.epoch === authority.splitEpoch - 1)
  if (
    local === undefined ||
    prior === undefined ||
    local.fact.authHash === authority.otherAuthHash ||
    !prior.fact.members.some(
      (member) =>
        member.keyHash === authority.responderKeyHash && member.signerDID === captured.signer,
    )
  )
    return false
  const notice = records.find((row) => row.kind === 'notice' && row.id === authority.noticeID)
  if (
    notice?.kind !== 'notice' ||
    notice.key.groupID !== attempt.source.groupID ||
    notice.notice.closedAt !== null ||
    notice.notice.splitEpoch !== authority.splitEpoch
  )
    return false
  const branch = notice.notice.branches.find(
    (branch) => branch.authHash === authority.otherAuthHash,
  )
  if (branch === undefined) return false
  const knownFrames = records.flatMap((row) =>
    row.kind === 'evidence'
      ? [row.first, row.second]
      : row.kind === 'publication' && row.frame !== null
        ? [row.frame]
        : [],
  )
  let witnessed = false
  for (const signer of branch.signers) {
    let equivocating = notice.notice.equivocations.some(
      (equivocator) => equivocator.keyHash === signer.keyHash,
    )
    for (const frame of knownFrames) {
      let body: ReturnType<typeof decodeEpochCheckpoint>['body']
      try {
        body = decodeEpochCheckpoint(frame).body
      } catch {
        continue
      }
      if (
        body.epoch !== authority.splitEpoch ||
        body.keyHash !== signer.keyHash ||
        body.authHash === authority.otherAuthHash
      )
        continue
      const checked = await verifyCheckpointPair({
        crypto: environment.options.crypto,
        first: frame,
        second: frame,
        localRosterFact: encodeEpochRosterFact({ ...local.fact, authHash: body.authHash }),
        eligibilityRosterFact: prior.row.canonical,
      })
      if (checked.kind === 'agreement' && checked.signerDID === signer.signerDID) {
        equivocating = true
        break
      }
    }
    if (equivocating) continue
    for (const evidence of records) {
      if (evidence.kind !== 'evidence' || evidence.noticeID !== authority.noticeID) continue
      for (const frame of [evidence.first, evidence.second]) {
        const body = decodeEpochCheckpoint(frame).body
        if (
          body.epoch !== authority.splitEpoch ||
          body.authHash !== authority.otherAuthHash ||
          body.keyHash !== signer.keyHash
        )
          continue
        const result = await verifyCheckpointPair({
          crypto: environment.options.crypto,
          first: frame,
          second: frame,
          localRosterFact: encodeEpochRosterFact({
            ...local.fact,
            authHash: authority.otherAuthHash,
          }),
          eligibilityRosterFact: prior.row.canonical,
        })
        if (result.kind === 'agreement' && result.signerDID === signer.signerDID) witnessed = true
      }
    }
  }
  if (!witnessed) return false
  const lineage = await verifyRecoveryLineage({
    trust: recoveryTrustInputs(source.trust),
    options: environment.options,
    frames: captured.lineage,
    signerKeyHash: authority.responderKeyHash,
    epoch,
    authHash: checkpointAuthHash({
      groupID: source.key.groupID,
      genesisHash: local.fact.genesisHash,
      epoch,
      epochAuthenticator: captured.groupInfoAuthenticator,
    }),
  })
  if (
    !lineage?.some(
      (frame) => frame.epoch === authority.splitEpoch && frame.authHash === authority.otherAuthHash,
    )
  )
    return false
  return forkCaptureTranscriptPermitted({
    splitEpoch: authority.splitEpoch,
    epoch,
    confirmedTranscriptHash: toB64U(info.groupInfo.groupContext.confirmedTranscriptHash),
    facts: facts.map(({ fact }) => fact),
  })
}

export function forkCaptureTranscriptPermitted(params: {
  splitEpoch: number
  epoch: number
  confirmedTranscriptHash: string
  facts: Array<{ epoch: number; confirmedTranscriptHash: string }>
}): boolean {
  if (params.epoch < params.splitEpoch || params.facts.length === 0) return false
  const offered = params.facts.find((fact) => fact.epoch === params.epoch)
  const oldest = Math.min(...params.facts.map((fact) => fact.epoch))
  const newest = Math.max(...params.facts.map((fact) => fact.epoch))
  return (
    params.epoch > newest ||
    (params.epoch >= oldest &&
      offered !== undefined &&
      offered.confirmedTranscriptHash !== params.confirmedTranscriptHash)
  )
}

const environmentBindings = new WeakMap<
  RecoveryEnvironment,
  {
    executor: ReturnType<typeof registrySourceExecutor>['executor']
    binding: SourceBinding
    signal: AbortSignal
  }
>()
async function recoveryEnvironmentInReads(
  reads: EntryReads,
  key: GroupKey,
  environment: RecoveryEnvironment,
): Promise<RecoveryEnvironment> {
  const bound = environmentBindings.get(environment)
  if (bound === undefined) {
    await readSourceMetadata(reads, key)
    return scopedRecoveryEnvironment(
      environment,
      sourceCryptoScope(entryReadsAttempt(reads), () => {}),
    )
  }
  const scope = await ownedRecoveryScope(bound.executor, bound.binding, reads, bound.signal)
  return scopedRecoveryEnvironment(environment, scope)
}
