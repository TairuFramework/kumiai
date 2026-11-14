import { nobleCrypto } from '@kokuin/crypto'
import type { ControllerBinding } from '@kumiai/mls'
import { createNobleCryptoProvider } from '@kumiai/mls'
import type {
  AdmissionContext,
  AdoptionWriteFactory,
  CapturedPendingRecovery,
  CapturedRecoveryPort,
  CapturedRejoinRecord,
  EpochIdentity,
  EvictionInstallResult,
  GroupKey,
  GroupMLS,
  PendingRecovery,
  ResyncProof,
} from '@kumiai/rpc'
import { controlSafetyHeld, isHardControlHold } from '@kumiai/rpc'

import { branchAbandonmentPreparer } from '../branch-history.js'
import type { ClosingMutation, EntryReads } from '../entry-capability.js'
import { entryReadsAttempt } from '../entry-capability.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import { DisplacedGroupHandleError, GroupStateConflictError } from '../persistence-errors.js'
import {
  type RecoveryBindingRequest,
  type RecoveryCandidate,
  reconcileRecoveryCaptureInScope,
  validateRecoveryCandidateInScope,
} from '../recovery.js'
import {
  bindRecoveryKeyScope,
  disposeRecoveryRequests,
  type RecoveryRequestAssociation,
  recoveryCandidateRequestKey,
  recoveryRecordKey,
  recoveryRequestKey,
  retainRecoveryRequest,
  trackRecoveryCandidateRecord,
} from '../recovery-request-keys.js'
import type { AdmissionExecution } from './admission-configuration.js'
import type { RegistryRecoveryCoordinator } from './recovery-coordinator.js'
import { readRecoveryRecordInReads } from './recovery-coordinator.js'
import { SourceProjectionUnavailableError } from './source-command-runtime.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import { sourceCryptoScope } from './source-crypto-commands.js'
import { admitOwnedSource, assertCryptoBinding } from './source-executor.js'
import type { SourceBinding, SourceCommand, SourceExecutor } from './source-executor-types.js'
import { replayRecoveryInScope } from './switch.js'
import type {
  ManagedRecoveryCandidate,
  RegistryRecoverySource,
  RegistrySwitchParams,
} from './types.js'
import type { RecoveryEnvironment } from './validation.js'
import { registryOptions } from './validation.js'

type CommandFor<F extends (...args: never) => unknown> = SourceCommand<
  Parameters<F>,
  Awaited<ReturnType<F>>
>
export type RecoveryValidationCommands = {
  'recovery.validateCandidate': SourceCommand<CapturedRejoinRecord, EpochIdentity>
  'recovery.abandonment': CommandFor<RegistryRecoveryCoordinator['prepareBranchAbandonment']>
}
export type RecoveryCommands = RecoveryValidationCommands & {
  'recovery.resolveSwitch': CommandFor<RegistryRecoveryCoordinator['resolveRecoverySwitch']>
  'recovery.replay': SourceCommand<
    { key: GroupKey; recordID: string; authorisationID?: string },
    ManagedRecoveryCandidate
  >
  'recovery.switch.prepare': SourceCommand<
    [ManagedRecoveryCandidate, RegistrySwitchParams],
    ClosingMutation
  >
  'recovery.legacyBuild': CommandFor<GroupMLS['applyRecovery']>
  'recovery.legacyRestore': CommandFor<GroupMLS['restoreRecovery']>
  'recovery.request': CommandFor<GroupMLS['createRecoveryRequest']>
  'recovery.sign': CommandFor<GroupMLS['signRecoveryConfirmation']>
  'recovery.export': CommandFor<GroupMLS['exportRecoverySecret']>
  'recovery.inspect': CommandFor<CapturedRecoveryPort['inspectCapture']>
  'recovery.absence': CommandFor<NonNullable<CapturedRecoveryPort['checkRosterAbsence']>>
  'recovery.openVerdict': CommandFor<GroupMLS['openRecoveryVerdict']>
  'recovery.build': CommandFor<CapturedRecoveryPort['applyRecovery']>
  'recovery.restore': CommandFor<CapturedRecoveryPort['restoreRecovery']>
  'recovery.reconcile': CommandFor<CapturedRecoveryPort['reconcileCapture']>
  'recovery.authoriseFork': CommandFor<RegistryRecoveryCoordinator['authoriseForkRecovery']>
  'recovery.checkFork': CommandFor<RegistryRecoveryCoordinator['checkForkRecoveryCapture']>
  'recovery.settleFork': CommandFor<RegistryRecoveryCoordinator['settleForkRecoveryCapture']>
  'recovery.sealAbsence': CommandFor<NonNullable<CapturedRecoveryPort['sealRosterAbsence']>>
  'recovery.sealInfo': CommandFor<GroupMLS['sealGroupInfo']>
  'recovery.sealLegacyInfo': SourceCommand<[request: Uint8Array], Uint8Array>
  'recovery.sealVerdict': CommandFor<GroupMLS['sealRecoveryVerdict']>
  'recovery.confirmation': CommandFor<GroupMLS['confirmationKey']>
  'recovery.prepare': CommandFor<GroupMLS['prepareRecovery']>
  'recovery.candidateVerdict': SourceCommand<
    { id: string; opened: Parameters<CapturedPendingRecovery['judgeVerdict']>[0] },
    Awaited<ReturnType<CapturedPendingRecovery['judgeVerdict']>>
  >
  'recovery.candidateReplay': SourceCommand<{ id: string }, ManagedRecoveryCandidate>
  'recovery.candidateKey': SourceCommand<
    { id: string; args: Parameters<CapturedPendingRecovery['confirmationKey']> },
    Uint8Array
  >
}
const names = new Set<string>([
  'recovery.resolveSwitch',
  'recovery.replay',
  'recovery.switch.prepare',
  'recovery.validateCandidate',
  'recovery.abandonment',
  'recovery.legacyBuild',
  'recovery.legacyRestore',
  'recovery.request',
  'recovery.sign',
  'recovery.export',
  'recovery.inspect',
  'recovery.absence',
  'recovery.openVerdict',
  'recovery.build',
  'recovery.restore',
  'recovery.reconcile',
  'recovery.authoriseFork',
  'recovery.checkFork',
  'recovery.settleFork',
  'recovery.sealAbsence',
  'recovery.sealInfo',
  'recovery.sealLegacyInfo',
  'recovery.sealVerdict',
  'recovery.confirmation',
  'recovery.prepare',
  'recovery.candidateKey',
  'recovery.candidateVerdict',
  'recovery.candidateReplay',
] satisfies Array<keyof RecoveryCommands>)
export const isRecoveryCommand = (name: string): name is keyof RecoveryCommands => names.has(name)

// A failed private attempt returns a public renewal request only after its owner is released.
type RecoveryExpectation = Omit<RegistryRecoverySource, 'trust'>
function expectation(source: RegistryRecoverySource): RecoveryExpectation {
  const { trust: _trust, ...value } = source
  return copyStoredValue(value)
}
export class RecoveryBindingRenewal extends Error {
  #request: RecoveryBindingRequest
  #expectedSource: RecoveryExpectation
  constructor(request: RecoveryBindingRequest, source: RegistryRecoverySource) {
    super('Recovery binding renewal required')
    this.#request = copyStoredValue(request)
    this.#expectedSource = expectation(source)
  }
  get expectedSource(): RecoveryExpectation {
    return copyStoredValue(this.#expectedSource)
  }
  get request(): RecoveryBindingRequest {
    return copyStoredValue(this.#request)
  }
}
export type RecoveryRenewal = {
  request: RecoveryBindingRequest
  binding: ControllerBinding | null
}
type RecoveryRegistration = {
  candidateSlot: string
  binding: SourceBinding
  port(
    reads: EntryReads,
    source: RegistryRecoverySource,
    scope: SourceCryptoScope,
    renewal?: RecoveryRenewal,
  ): Promise<{
    port: GroupMLS
    restoreCandidate(bytes: Uint8Array, key: Uint8Array): Promise<CapturedPendingRecovery>
  }>
  execute<T extends keyof RecoveryCommands>(
    command: T,
    input: RecoveryCommands[T]['input'],
  ): Promise<RecoveryCommands[T]['output']>
  acceptManaged(
    candidate: ManagedRecoveryCandidate,
    source: RegistryRecoverySource,
    proof: ResyncProof,
    write: AdoptionWriteFactory,
    admission?: AdmissionContext,
  ): Promise<EvictionInstallResult>
  acceptLegacy(
    candidate: RecoveryCandidate,
    write: AdoptionWriteFactory,
    admission?: AdmissionContext,
  ): Promise<EvictionInstallResult>
  assertCurrent(): void
}
const registrations = new WeakMap<SourceExecutor, Map<string, RecoveryRegistration>>()
const requests = new WeakMap<object, RecoveryRegistration>()
const renewals = new WeakMap<object, RecoveryRenewal>()
const expectations = new WeakMap<object, RecoveryExpectation>()
export function configureRecoveryRequest(
  request: object,
  registration: RecoveryRegistration,
  renewal?: RecoveryRenewal,
  expectedSource?: RecoveryExpectation,
): void {
  requests.set(request, registration)
  if (renewal !== undefined) renewals.set(request, copyStoredValue(renewal))
  if (expectedSource !== undefined) expectations.set(request, copyStoredValue(expectedSource))
}
export function recoveryRequestConfiguration(request: object) {
  return requests.get(request)
}
export function recoveryRequestExpectation(request: object) {
  return expectations.get(request)
}
export function recoveryRequestRenewal(request: object) {
  return copyStoredValue(renewals.get(request))
}
export function registerRecoveryCommands(
  executor: SourceExecutor,
  registration: RecoveryRegistration,
): void {
  const groups = registrations.get(executor) ?? new Map<string, RecoveryRegistration>()
  groups.set(JSON.stringify(registration.binding), registration)
  registrations.set(executor, groups)
}
export function releaseRecoveryCommands(executor: SourceExecutor): void {
  disposeRecoveryRequests(executor)
  registrations.delete(executor)
  entryRunners.delete(executor)
}

type Candidate = {
  binding: SourceBinding
  pending: CapturedPendingRecovery | RecoveryCandidate
  envelope: Uint8Array
  admittedEnvelope: Uint8Array
  requestKey: Uint8Array
  association: RecoveryRequestAssociation
  legacy: boolean
}
const candidates = new WeakMap<RecoveryRegistration, Map<string, Candidate>>()
export async function runRecoveryCommand<T extends keyof RecoveryCommands>(params: {
  executor: SourceExecutor
  binding: SourceBinding
  command: T
  input: RecoveryCommands[T]['input']
  reads: EntryReads
  source: RegistryRecoverySource
  scope: SourceCryptoScope
  environment: RecoveryEnvironment
  configuration?: RecoveryRegistration
  renewal?: RecoveryRenewal
  expectedSource?: RecoveryExpectation
}): Promise<RecoveryCommands[T]['output']> {
  const { scope, command, binding } = params
  bindRecoveryKeyScope(params.reads, binding)
  const environment = {
    ...scopedRecoveryEnvironment(params.environment, scope),
    assertNotTerminal: scope.assertLive,
    accept: async () => {
      throw new Error('Validation cannot install')
    },
  }
  if (command === 'recovery.replay') {
    return (await replayRecoveryInScope({
      ...params,
      input: params.input as RecoveryCommands['recovery.replay']['input'],
      environment,
    })) as RecoveryCommands[T]['output']
  }
  if (command === 'recovery.reconcile') {
    const [record, reply] = params.input as RecoveryCommands['recovery.reconcile']['input']
    if (record.stage === 'confirmed' && record.forkRecovery === undefined) {
      const control = await params.reads.control(binding.key.incarnation)
      if (controlSafetyHeld(control) !== null || isHardControlHold(control.controlHold))
        return { kind: 'held' } as RecoveryCommands[T]['output']
      const saved = await readRecoveryRecordInReads(
        params.reads,
        binding.key,
        record.authorisationID ?? undefined,
      )
      if (!sameStoredValue(saved, record) || !sameStoredValue(record.source.key, binding.key))
        throw new GroupStateConflictError('Accepted recovery moved')
      return (await reconcileRecoveryCaptureInScope({
        source: record.source as RegistryRecoverySource,
        target: record.target,
        record,
        requestKey: await recoveryRecordKey(params.reads, record),
        reply: {
          ...reply,
          requestKey: await recoveryRequestKey(params.reads, binding, reply.requestKey, {
            requestID: reply.requestID,
          }),
        },
        environment,
      })) as RecoveryCommands[T]['output']
    }
  }
  if (command === 'recovery.validateCandidate') {
    const value = await validateRecoveryCandidateInScope({
      record: params.input as CapturedRejoinRecord,
      requestKey: await recoveryRecordKey(params.reads, params.input as CapturedRejoinRecord),
      source: params.source,
      environment,
    })
    scope.assertLive()
    return value as RecoveryCommands[T]['output']
  }
  if (command === 'recovery.abandonment') {
    const value = await branchAbandonmentPreparer(params.reads, {
      environment,
      source: params.source,
      scope,
    })(...(params.input as RecoveryCommands['recovery.abandonment']['input']))
    scope.assertLive()
    return value as RecoveryCommands[T]['output']
  }
  const registration =
    params.configuration ?? registrations.get(params.executor)?.get(JSON.stringify(binding))
  if (
    registration === undefined ||
    JSON.stringify(registration.binding) !== JSON.stringify(binding)
  )
    throw new DisplacedGroupHandleError('Recovery facade belongs to another source')
  scope.assertLive()
  if (
    params.expectedSource !== undefined &&
    !sameStoredValue(expectation(params.source), params.expectedSource)
  )
    throw new DisplacedGroupHandleError('Recovery source changed during binding renewal')
  const { port, restoreCandidate } = await registration.port(
    params.reads,
    params.source,
    scope,
    params.renewal,
  )
  scope.assertLive()
  const captured = port.capturedRecovery
  if (captured === undefined) throw new GroupStateConflictError('Captured recovery port required')
  const input = copyStoredValue(params.input)
  let candidateRecord: RecoveryRequestAssociation['record']
  const resolveKey = (reference: Uint8Array, requestID?: string) =>
    recoveryRequestKey(params.reads, binding, reference, {
      requestID,
    })
  if (command === 'recovery.inspect') {
    const [reply] = input as RecoveryCommands['recovery.inspect']['input']
    reply.requestKey = await resolveKey(reply.requestKey, reply.requestID)
  } else if (['recovery.build', 'recovery.absence'].includes(command)) {
    const args = input as [Uint8Array, string, Uint8Array]
    args[2] = await resolveKey(args[2], args[1])
  } else if (command === 'recovery.legacyBuild' || command === 'recovery.openVerdict') {
    const [request] = input as RecoveryCommands['recovery.legacyBuild']['input']
    request.requestKey = await resolveKey(request.requestKey, request.requestID)
  } else if (command === 'recovery.restore' || command === 'recovery.legacyRestore') {
    const args = input as [Uint8Array, Uint8Array]
    const resolved = await recoveryCandidateRequestKey(
      params.reads,
      binding,
      args[1],
      [args[0]],
      registration.candidateSlot,
      { allowUnrecordedCandidate: false },
    )
    args[1] = resolved.key
    candidateRecord = resolved.record
  } else if (command === 'recovery.reconcile') {
    const args = input as RecoveryCommands['recovery.reconcile']['input']
    args[0].requestKey = await recoveryRecordKey(params.reads, args[0])
    args[1].requestKey = await resolveKey(args[1].requestKey, args[1].requestID)
  }
  let result: unknown
  switch (command) {
    case 'recovery.legacyBuild':
      result = await port.applyRecovery(
        ...(input as RecoveryCommands['recovery.legacyBuild']['input']),
      )
      break
    case 'recovery.legacyRestore':
      result = await port.restoreRecovery(
        ...(input as RecoveryCommands['recovery.legacyRestore']['input']),
      )
      break
    case 'recovery.request': {
      const args = input as RecoveryCommands['recovery.request']['input']
      const held = await port.createRecoveryRequest(...args)
      scope.assertLive()
      result = {
        request: held.request,
        requestKey: retainRecoveryRequest(
          params.reads,
          binding,
          args[0].requestID,
          held.requestKey,
          params.executor,
        ),
      }
      held.requestKey.fill(0)
      break
    }
    case 'recovery.sign':
      result = await port.signRecoveryConfirmation(
        ...(input as RecoveryCommands['recovery.sign']['input']),
      )
      break
    case 'recovery.export':
      result = await port.exportRecoverySecret()
      break
    case 'recovery.inspect':
      result = await captured.inspectCapture(
        ...(input as RecoveryCommands['recovery.inspect']['input']),
      )
      break
    case 'recovery.absence':
      result = await captured.checkRosterAbsence?.(
        ...(input as RecoveryCommands['recovery.absence']['input']),
      )
      break
    case 'recovery.openVerdict':
      result = await port.openRecoveryVerdict(
        ...(input as RecoveryCommands['recovery.openVerdict']['input']),
      )
      break
    case 'recovery.build':
      result = await captured.applyRecovery(
        ...(input as RecoveryCommands['recovery.build']['input']),
      )
      break
    case 'recovery.restore':
      result = await captured.restoreRecovery(
        ...(input as RecoveryCommands['recovery.restore']['input']),
      )
      break
    case 'recovery.reconcile':
      result = await captured.reconcileCapture(
        ...(input as RecoveryCommands['recovery.reconcile']['input']),
      )
      break
    case 'recovery.sealAbsence':
      result =
        (await captured.sealRosterAbsence?.(
          ...(input as RecoveryCommands['recovery.sealAbsence']['input']),
        )) ?? null
      break
    case 'recovery.sealInfo':
      result = await port.sealGroupInfo(
        ...(input as RecoveryCommands['recovery.sealInfo']['input']),
      )
      break
    case 'recovery.sealLegacyInfo':
      result = await port.sealGroupInfo(
        ...(input as RecoveryCommands['recovery.sealLegacyInfo']['input']),
      )
      break
    case 'recovery.sealVerdict':
      result = await port.sealRecoveryVerdict(
        ...(input as RecoveryCommands['recovery.sealVerdict']['input']),
      )
      break
    case 'recovery.confirmation':
      result = await port.confirmationKey(
        ...(input as RecoveryCommands['recovery.confirmation']['input']),
      )
      break
    case 'recovery.prepare':
      result = await port.prepareRecovery()
      break
    case 'recovery.candidateReplay':
    case 'recovery.candidateVerdict':
    case 'recovery.candidateKey': {
      const { id, args } = input as RecoveryCommands['recovery.candidateKey']['input']
      const saved = candidates.get(registration)?.get(id)
      if (saved === undefined) throw new GroupStateConflictError('Unknown recovery candidate')
      if (!sameStoredValue(saved.binding, binding))
        throw new DisplacedGroupHandleError('Recovery candidate source is superseded')
      // Restore under this command's authority. Old suites and continuations are never revived.
      const resolved = await recoveryCandidateRequestKey(
        params.reads,
        binding,
        saved.requestKey,
        [saved.admittedEnvelope, saved.envelope],
        registration.candidateSlot,
        { association: saved.association.record },
      )
      if (resolved.candidate !== undefined) saved.admittedEnvelope = resolved.candidate
      if (command === 'recovery.candidateReplay') {
        const record = resolved.record
        if (record === undefined || !('id' in record))
          throw new GroupStateConflictError('Recorded recovery candidate required')
        result = await replayRecoveryInScope({
          ...params,
          input: {
            key: binding.key,
            recordID: record.id as string,
            authorisationID:
              registration.candidateSlot === 'control'
                ? undefined
                : registration.candidateSlot.slice('manual:'.length),
          },
          environment,
        })
        break
      }
      const key = resolved.key
      const pending = saved.legacy
        ? ((await port.restoreRecovery(saved.envelope, copyStoredValue(key))) as RecoveryCandidate)
        : await restoreCandidate(saved.envelope, copyStoredValue(key))
      result =
        command === 'recovery.candidateVerdict'
          ? await pending.judgeVerdict(
              (input as RecoveryCommands['recovery.candidateVerdict']['input']).opened,
            )
          : await pending.confirmationKey(...args)
      scope.assertLive()
      saved.envelope = pending.serialize()
      saved.pending = pending
      break
    }
    default:
      throw new GroupStateConflictError('Recovery entry command requires its coordinator')
  }
  scope.assertLive()
  if (
    [
      'recovery.build',
      'recovery.restore',
      'recovery.legacyBuild',
      'recovery.legacyRestore',
    ].includes(command) &&
    result !== null &&
    !('renewalRequired' in (result as object))
  ) {
    const pending = result as CapturedPendingRecovery | RecoveryCandidate
    const id = crypto.randomUUID()
    const legacy = command === 'recovery.legacyBuild' || command === 'recovery.legacyRestore'
    const key =
      command === 'recovery.legacyBuild'
        ? (params.input as RecoveryCommands['recovery.legacyBuild']['input'])[0].requestKey
        : command === 'recovery.build'
          ? (params.input as RecoveryCommands['recovery.build']['input'])[2]
          : (params.input as RecoveryCommands['recovery.restore']['input'])[1]
    const envelope = pending.serialize()
    const saved: Candidate = {
      binding: copyStoredValue(binding),
      pending,
      envelope,
      admittedEnvelope: copyStoredValue(
        command === 'recovery.restore' || command === 'recovery.legacyRestore'
          ? (params.input as RecoveryCommands['recovery.restore']['input'])[0]
          : envelope,
      ),
      requestKey: copyStoredValue(key),
      association: trackRecoveryCandidateRecord(
        params.reads,
        binding,
        key,
        registration.candidateSlot,
        params.executor,
        candidateRecord,
      ),
      legacy,
    }
    const rows = candidates.get(registration) ?? new Map<string, Candidate>()
    rows.set(id, saved)
    candidates.set(registration, rows)
    const commit = copyStoredValue(pending.commit)
    const candidateIdentity = copyStoredValue(pending.candidateIdentity)
    const common = {
      get candidateIdentity() {
        return copyStoredValue(candidateIdentity)
      },
      get commit() {
        return copyStoredValue(commit)
      },
      epoch: pending.epoch,
      serialize() {
        registration.assertCurrent()
        return copyStoredValue(saved.envelope)
      },
      confirmationKey: (...args: Parameters<CapturedPendingRecovery['confirmationKey']>) =>
        registration.execute('recovery.candidateKey', { id, args }),
      markBindingUnusable: () => {
        registration.assertCurrent()
        saved.pending.markBindingUnusable()
      },
      judgeVerdict: (opened: Parameters<CapturedPendingRecovery['judgeVerdict']>[0]) =>
        registration.execute('recovery.candidateVerdict', { id, opened }),
    }
    if (legacy) {
      result = {
        ...common,
        onAccepted: async (write, admission) => {
          registration.assertCurrent()
          await registration.execute('recovery.candidateReplay', { id })
          return registration.acceptLegacy(saved.pending as RecoveryCandidate, write, admission)
        },
      } satisfies PendingRecovery
    } else {
      const captured = pending as CapturedPendingRecovery
      const source = copyStoredValue(captured.source)
      const target = copyStoredValue(captured.target)
      result = {
        ...common,
        get source() {
          return copyStoredValue(source)
        },
        get target() {
          return copyStoredValue(target)
        },
        onAccepted: async (...args: Parameters<CapturedPendingRecovery['onAccepted']>) => {
          registration.assertCurrent()
          const candidate = await registration.execute('recovery.candidateReplay', { id })
          return registration.acceptManaged(
            candidate,
            args[0] as RegistryRecoverySource,
            args[1],
            args[2],
            args[3],
          )
        },
      } satisfies CapturedPendingRecovery
    }
  }
  return result as RecoveryCommands[T]['output']
}
export type RecoveryEntryCommand =
  | 'recovery.resolveSwitch'
  | 'recovery.switch.prepare'
  | 'recovery.authoriseFork'
  | 'recovery.checkFork'
  | 'recovery.settleFork'
export function isRecoveryEntryCommand(command: string): command is RecoveryEntryCommand {
  return (
    command === 'recovery.resolveSwitch' ||
    command === 'recovery.switch.prepare' ||
    command === 'recovery.authoriseFork' ||
    command === 'recovery.checkFork' ||
    command === 'recovery.settleFork'
  )
}
type RecoveryEntryRunner = <T extends RecoveryEntryCommand>(
  binding: SourceBinding,
  command: T,
  input: RecoveryCommands[T]['input'],
  signal: AbortSignal,
  execution: AdmissionExecution,
) => Promise<RecoveryCommands[T]['output']>
const entryRunners = new WeakMap<SourceExecutor, Map<RecoveryEntryCommand, RecoveryEntryRunner>>()
export function registerRecoveryEntryRunner(
  executor: SourceExecutor,
  runner: RecoveryEntryRunner,
  commands: Array<RecoveryEntryCommand> = [
    'recovery.authoriseFork',
    'recovery.checkFork',
    'recovery.settleFork',
  ],
): void {
  const runners = entryRunners.get(executor) ?? new Map<RecoveryEntryCommand, RecoveryEntryRunner>()
  for (const command of commands) runners.set(command, runner)
  entryRunners.set(executor, runners)
}
export function runRecoveryEntry<T extends RecoveryEntryCommand>(
  executor: SourceExecutor,
  binding: SourceBinding,
  command: T,
  input: RecoveryCommands[T]['input'],
  signal: AbortSignal,
  execution: AdmissionExecution,
): Promise<RecoveryCommands[T]['output']> {
  const run = entryRunners.get(executor)?.get(command)
  if (run === undefined) throw new GroupStateConflictError('Missing recovery entry runner')
  return run(binding, command, input, signal, execution)
}
export function copyRecoveryInput<T>(command: string, input: T): T {
  if (!['recovery.authoriseFork', 'recovery.checkFork', 'recovery.settleFork'].includes(command))
    return copyStoredValue(input)
  const args = input as Array<unknown>
  return [...copyStoredValue(args.slice(0, -1)), args.at(-1)] as T
}
export function scopedRecoveryEnvironment(
  environment: RecoveryEnvironment,
  scope: SourceCryptoScope,
): RecoveryEnvironment {
  const crypto = scope.authority(environment.options.crypto ?? nobleCrypto)
  // Retained suites must not capture this operation's expiring crypto authority.
  const provider =
    environment.options.cryptoProvider ??
    createNobleCryptoProvider({ crypto: environment.options.crypto })
  return {
    ...environment,
    identity: scope.authority(environment.identity),
    options: {
      ...registryOptions(environment.options),
      crypto,
      cryptoProvider: {
        async getCiphersuiteImpl(id) {
          const suite = await scope.call(() => provider.getCiphersuiteImpl(id))
          scope.assertLive()
          return scope.authority(suite)
        },
      },
    },
  }
}
export async function ownedRecoveryScope(
  executor: SourceExecutor,
  binding: SourceBinding,
  reads: EntryReads,
  signal?: AbortSignal,
): Promise<SourceCryptoScope> {
  if (signal?.aborted) throw signal.reason
  try {
    assertCryptoBinding(executor, binding)
  } catch (error) {
    if (!(error instanceof SourceProjectionUnavailableError)) throw error
  }
  const admitted = await admitOwnedSource(executor, binding.key, reads)
  if (admitted.generation !== binding.generation)
    throw new DisplacedGroupHandleError('Recovery source is superseded')
  if (signal?.aborted) throw signal.reason
  bindRecoveryKeyScope(reads, binding)
  return sourceCryptoScope(entryReadsAttempt(reads), () => {
    if (signal?.aborted) throw signal.reason
    assertCryptoBinding(executor, binding)
  })
}
