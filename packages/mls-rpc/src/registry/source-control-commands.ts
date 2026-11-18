import type { OwnIdentity } from '@kokuin/token'
import {
  type CreateInviteParams,
  type CreateInviteResult,
  commitInvite,
  commitKeyRotation,
  commitLedgerEntries,
  createInvite,
  decodeClientState,
  encodeClientState,
  GroupHandle,
  type GroupOptions,
  type GroupPermission,
  openSealedLedger,
  type RevokeProofInput,
  removeMember,
  restoreGroup,
  SealedLedgerError,
  sealLedger,
} from '@kumiai/mls'
import type { EvictionPrerequisiteResult } from '@kumiai/rpc'
import {
  type AdmissionContext,
  type AdoptionExpected,
  type AdoptionWrite,
  type BuiltCommit,
  type CommitContext,
  type ControlAdoptionPort,
  type ControlBuildPort,
  type ControlFrameResult,
  type ControlSnapshot,
  type ControlStore,
  type ControlValidation,
  type ControlValidationPort,
  ControlWriteNotCommittedError,
  controlSafetyHeld,
  digestAppliedCommit,
  type EpochIdentity,
  EvictionRefused,
  encodeCommitFrame,
  encodeHandshakeFrame,
  type GroupMLS,
  HANDSHAKE_KIND,
  type HostBuilt,
  type ManagedBuiltFrame,
  type Operation,
  type OperationRequest,
  type PrepareControlResult,
  type ProcessCommitResult,
  type SaveControlBuild,
} from '@kumiai/rpc'
import { sha256 } from '@noble/hashes/sha2.js'
import { getRetryDelay } from '@sozai/async'
import { toB64U } from '@sozai/codec'
import type { Runtime } from '@sozai/runtime'

import type { UnmanagedControlHandleAccess } from '../access.js'
import { processOwnedCommit } from '../apply-commit.js'
import { autoRotationRequest, buildKeyRotation, isAutoRotation } from '../auto-rotation.js'
import { copyBytes } from '../bytes.js'
import { createControlAdoptionPort } from '../control-adoption.js'
import {
  createStandaloneControlBuildPort,
  isControlBuildRejection,
  type ManagedControlBuildParams,
} from '../control-build.js'
import { decodeControlJournal } from '../control-journal.js'
import { createControlValidationPort, validateRecoveryCommit } from '../control-validation.js'
import type { EntryCapability, EntryReads } from '../entry-capability.js'
import { copyStoredValue, sameStoredValue } from '../memory-incarnation-stores.js'
import type { LedgerEntrySlot } from '../mls.js'
import { encodeStoredValue } from '../persistence-codec.js'
import { DisplacedGroupHandleError, GroupStateConflictError } from '../persistence-errors.js'
import type { GroupKey, GroupTransaction } from '../persistence-types.js'
import { recoveryRequestKey } from '../recovery-request-keys.js'
import { buildRevokeProofOnHandle } from '../revoke.js'
import { type AdmissionExecution, setAdmissionExecution } from './admission-configuration.js'
import type { RegistryControlBatchEntry } from './control-batch.js'
import { SourceProjectionUnavailableError } from './source-command-runtime.js'
import type { SourceCryptoScope } from './source-crypto-commands.js'
import { assertCryptoBinding } from './source-executor.js'
import type {
  SourceBinding,
  SourceCommand,
  SourceExecutor,
  SourceExecutorControl,
} from './source-executor-types.js'
import type { ManagedRecoveryCandidate } from './types.js'

export type ManagedInviteParams = Pick<CreateInviteParams, 'recipientDID' | 'controllerLog'> &
  (
    | { permission: GroupPermission; entries?: never }
    | { permission?: never; entries?: Array<string> }
  )
export type ManagedBuildInput =
  | {
      kind: 'invite'
      keyPackage: Parameters<typeof commitInvite>[0]['keyPackage']
      invite: Parameters<typeof commitInvite>[0]['invite']
    }
  | { kind: 'remove'; leafIndex: number; ledgerEntries?: Array<string> }
  | { kind: 'ledger'; tokens: Array<string> }
  | { kind: 'rotation' }
  | { kind: 'revoke'; input: RevokeProofInput }
type CommandFor<T extends (...args: never) => unknown> = SourceCommand<
  Parameters<T>,
  Awaited<ReturnType<T>>
>
type ValidationCommand<T extends (...args: never) => unknown> = SourceCommand<
  { id: string; args: Parameters<T> },
  Awaited<ReturnType<T>>
>
export type ManagedCommitInput = { commit: Uint8Array; context: CommitContext }
export function copyControlInput<T>(command: string, value: T): T {
  if (command !== 'control.processCommit') return copyStoredValue(value)
  const input = value as ManagedCommitInput
  return {
    commit: copyBytes(input.commit),
    context: {
      ...input.context,
      sealedEntries:
        input.context.sealedEntries === undefined
          ? undefined
          : copyBytes(input.context.sealedEntries),
    },
  } as T
}
export type CommitCommands = {
  'control.processCommit': SourceCommand<ManagedCommitInput, ProcessCommitResult>
}
export type ControlCommands = CommitCommands & {
  'control.createInvite': SourceCommand<ManagedInviteParams, CreateInviteResult>
  'control.build': SourceCommand<{ op: Operation; input: ManagedBuildInput }, ManagedBuiltFrame>
  'control.save': SourceCommand<{ id: string; frame: ControlFrameResult }, PrepareControlResult>
  'control.rotate': SourceCommand<undefined, OperationRequest | null>
  'control.revoke': SourceCommand<{ op: Operation; input: RevokeProofInput }, ManagedBuiltFrame>
  'control.restoreValidation': CommandFor<ControlValidationPort['restoreValidation']>
  'control.adopt': SourceCommand<
    [Uint8Array, Parameters<ControlAdoptionPort['adopt']>[1], AdoptionWrite],
    Awaited<ReturnType<ControlAdoptionPort['adopt']>>
  >
  'control.adoptRef': SourceCommand<
    { candidate: ManagedRecoveryCandidate; expected: AdoptionExpected; write: AdoptionWrite },
    'installed' | 'noop' | 'moved' | EvictionPrerequisiteResult
  >
  'control.header': CommandFor<GroupMLS['readCommitHeader']>
  'control.validateRecoveryCommit': CommandFor<GroupMLS['validateRecoveryCommit']>
  'ledger.seal': CommandFor<GroupMLS['sealLedger']>
  'ledger.open': CommandFor<GroupMLS['openSealedLedger']>
  'ledger.bootstrap': CommandFor<GroupMLS['bootstrapLedger']>
  'control.validation.header': ValidationCommand<ControlValidation['readCommitHeader']>
  'control.validation.frame': ValidationCommand<ControlValidation['validateFrame']>
  'control.validation.own': ValidationCommand<ControlValidation['verifyOwn']>
}
const controlCommandNames = new Set<string>([
  'control.processCommit',
  'control.createInvite',
  'control.build',
  'control.save',
  'control.rotate',
  'control.revoke',
  'control.restoreValidation',
  'control.adopt',
  'control.adoptRef',
  'control.header',
  'control.validateRecoveryCommit',
  'ledger.seal',
  'ledger.open',
  'ledger.bootstrap',
  'control.validation.header',
  'control.validation.frame',
  'control.validation.own',
] satisfies Array<keyof ControlCommands>)
export function isControlCommand(name: string): name is keyof ControlCommands {
  return controlCommandNames.has(name)
}
export function isControlEntryCommand(name: keyof ControlCommands): boolean {
  return (
    name === 'control.processCommit' ||
    name === 'control.build' ||
    name === 'control.revoke' ||
    name === 'control.save' ||
    name === 'control.adopt' ||
    name === 'control.adoptRef' ||
    name === 'ledger.bootstrap'
  )
}
export type SourceControlContext = {
  scope: SourceCryptoScope
  access: UnmanagedControlHandleAccess
  control: ControlStore
  identity: OwnIdentity
  options: GroupOptions
  restoreCandidate(bytes: Uint8Array): Promise<GroupHandle>
  restoreSource: NonNullable<Parameters<typeof createControlValidationPort>[0]['restoreSource']>
  restorePermitSource?: NonNullable<
    Parameters<typeof createControlValidationPort>[0]['restoreSource']
  >
  saveBuilt?: SaveControlBuild
}
export type SourceControlPrimitives = {
  build(op: Operation, input: ManagedBuildInput, group: GroupHandle): Promise<HostBuilt>
  restoreSource: SourceControlContext['restoreSource']
  restoreValidationSource: typeof restoreGroup
  validation(entryLabel?: string): ControlValidationPort
}
const nativePrimitives = new WeakMap<GroupHandle, SourceControlPrimitives>()
export function bindSourceControlPrimitives(
  handle: GroupHandle,
  primitives: SourceControlPrimitives,
): GroupHandle {
  nativePrimitives.set(handle, primitives)
  return handle
}
export function restoreControlValidationSource(
  handle: GroupHandle,
  input: Parameters<typeof restoreGroup>[0],
): Promise<GroupHandle> {
  return (nativePrimitives.get(handle)?.restoreValidationSource ?? restoreGroup)(input)
}
type BuildConfiguration = {
  admission?: AdmissionContext
  lease?: AdmissionExecution['lease']
  entrySlot?: LedgerEntrySlot
  now: number
  entryLabel?: string
  enteredAt?: number
  runtime?: Runtime
  mutationID?: string
  /** The caller's slot: it recognises only the refusal this build threw. */
  refusal?: { error?: BuildRefused }
}
const configurations = new WeakMap<object, Omit<BuildConfiguration, 'admission'>>()
export const sourceControlConfiguration = (request: object) => configurations.get(request)
type ControlCandidate = {
  binding: SourceBinding
  expected: AdoptionExpected
  identity: EpochIdentity
  digest: string
  journalDigest: string
  payloadDigest?: string
}
type PreparedBuild = {
  binding: SourceBinding
  intent: Operation & { stage: 'intent' }
  built: Parameters<SaveControlBuild>[1]
  expected: AdoptionExpected
  reference: ControlCandidate
}
type Registration = {
  inspectAdoption(
    binding: SourceBinding,
    prepared: ControlCandidate,
    input: ControlCommands['control.adoptRef']['input'],
  ): Promise<'current' | 'noop' | 'moved'>
  read(reads: EntryReads, scope: SourceCryptoScope): Promise<SourceControlContext>
  batch: RegistryControlBatchEntry
  context(
    local: Parameters<Parameters<RegistryControlBatchEntry['run']>[0]['prepare']>[0],
  ): SourceControlContext
  adapter: ControlAdapter
  candidates: Map<string, ControlCandidate>
  builds: Map<string, PreparedBuild>
  expiry: Map<string, ReturnType<typeof setTimeout>>
}
const registrations = new WeakMap<object, Map<string, Registration>>()
const adapters = new WeakMap<object, ControlAdapter>()
export type ControlAdapter = {
  releaseBuild(id: string): void
  execute<TName extends keyof ControlCommands>(
    name: TName,
    input: ControlCommands[TName]['input'],
    configuration?: BuildConfiguration,
  ): Promise<ControlCommands[TName]['output']>
}
export function controlCommands(access: object): ControlAdapter | undefined {
  return adapters.get(access)
}
export function bindControlCommands(access: object, adapter: ControlAdapter): void {
  adapters.set(access, adapter)
}
export function copyControlCommands(source: object, destination: object): void {
  const adapter = adapters.get(source)
  if (adapter !== undefined) adapters.set(destination, adapter)
}
export function createControlCommandAdapter<TTx extends GroupTransaction>(params: {
  coordinator: object
  executor: SourceExecutor
  control: SourceExecutorControl
  capability: EntryCapability<TTx>
  binding: SourceBinding
  assertAvailable(): void
  diagnoseFailure(error: unknown): Promise<void>
}): ControlAdapter {
  const origin = copyStoredValue(params.binding)
  return {
    releaseBuild(id) {
      const registration = registrations
        .get(params.coordinator)
        ?.get(JSON.stringify([origin.key.groupID, origin.key.incarnation]))
      if (registration !== undefined) discardBuild(registration, id)
    },
    async execute(command, input, configuration) {
      params.capability.assertRoot()
      const admittedInput = copyControlInput(command, input)
      const admittedConfiguration =
        configuration === undefined ? undefined : { ...configuration, enteredAt: Date.now() }
      params.assertAvailable()
      try {
        try {
          assertCryptoBinding(params.executor, origin)
        } catch (error) {
          if (!(error instanceof SourceProjectionUnavailableError)) throw error
          const fresh = await params.control.admit(origin.key, 'source')
          if (!sameStoredValue(fresh, origin))
            throw new DisplacedGroupHandleError('Control binding is superseded', { cause: error })
        }
        const request = { binding: origin, command, input: admittedInput }
        if (admittedConfiguration !== undefined) {
          const { admission, lease, ...storedConfiguration } = admittedConfiguration
          configurations.set(request, storedConfiguration)
          setAdmissionExecution(request, { admission, lease })
        }
        return (await params.executor.execute(request)).value
      } catch (error) {
        await params.diagnoseFailure(error)
        throw error
      }
    },
  }
}
export function registerSourceControl(
  coordinator: object,
  key: GroupKey,
  bodies: Omit<Registration, 'builds' | 'expiry' | 'candidates'>,
): void {
  let registered = registrations.get(coordinator)
  if (registered === undefined) {
    registered = new Map()
    registrations.set(coordinator, registered)
  }
  invalidateSourceControl(coordinator, key)
  registered.set(JSON.stringify([key.groupID, key.incarnation]), {
    ...bodies,
    candidates: new Map(),
    builds: new Map(),
    expiry: new Map(),
  })
}
function discardBuild(registration: Registration, id: string): void {
  clearTimeout(registration.expiry.get(id))
  registration.expiry.delete(id)
  registration.builds.delete(id)
}
function expireBuild(registration: Registration, id: string, delay: number): void {
  const deadline = Date.now() + Math.max(0, delay)
  const check = () => {
    if (!registration.builds.has(id)) return
    const remaining = deadline - Date.now()
    if (remaining <= 0) discardBuild(registration, id)
    else registration.expiry.set(id, setTimeout(check, Math.min(remaining, 2_147_483_647)))
  }
  check()
}
export function invalidateSourceControl(coordinator: object, key: GroupKey): void {
  const registration = registrations
    .get(coordinator)
    ?.get(JSON.stringify([key.groupID, key.incarnation]))
  if (registration === undefined) return
  registration.candidates.clear()
  for (const id of registration.builds.keys()) discardBuild(registration, id)
}
export function reconcileSourceControl(
  coordinator: object,
  key: GroupKey,
  control: ControlSnapshot | null,
  identity: AdoptionExpected['identity'] | undefined,
): void {
  const registration = registrations
    .get(coordinator)
    ?.get(JSON.stringify([key.groupID, key.incarnation]))
  if (registration === undefined) return
  for (const [id, prepared] of registration.builds) {
    if (
      (identity !== undefined && !sameStoredValue(identity, prepared.expected.identity)) ||
      (control !== null && !control.operations.some((op) => sameStoredValue(op, prepared.intent)))
    )
      discardBuild(registration, id)
  }
}
export function releaseSourceControl(coordinator: object): void {
  const registered = registrations.get(coordinator)
  if (registered !== undefined) {
    for (const registration of registered.values()) {
      registration.candidates.clear()
      for (const id of registration.builds.keys()) discardBuild(registration, id)
    }
  }
  registrations.delete(coordinator)
}
function validationID(built: BuiltCommit): string {
  return JSON.stringify([built.opID, built.payloadDigest, toB64U(sha256(built.journal))])
}
function validationFacade(
  adapter: ControlAdapter,
  id: string,
  source: AdoptionExpected,
  entryLabel?: string,
): ControlValidation {
  return {
    source: copyStoredValue(source),
    readCommitHeader: (...args) =>
      adapter.execute('control.validation.header', { id, args }, { now: Date.now(), entryLabel }),
    validateFrame: (...args) =>
      adapter.execute('control.validation.frame', { id, args }, { now: Date.now(), entryLabel }),
    verifyOwn: (...args) =>
      adapter.execute('control.validation.own', { id, args }, { now: Date.now(), entryLabel }),
  }
}
function registrationFor(coordinator: object, key: GroupKey): Registration {
  const value = registrations.get(coordinator)?.get(JSON.stringify([key.groupID, key.incarnation]))
  if (value === undefined) throw new GroupStateConflictError('Source control is not registered')
  return value
}
function serializeCandidate(group: GroupHandle): Uint8Array {
  return encodeStoredValue({
    state: encodeClientState(group.state),
    credential: group.credential,
    ledger: group.ledgerTokens,
  })
}
async function buildNative(
  op: Operation,
  input: ManagedBuildInput,
  group: GroupHandle,
  incarnation: number,
): Promise<HostBuilt> {
  if (input.kind === 'revoke')
    return buildRevokeProofOnHandle({
      group,
      incarnation,
      op,
      input: input.input,
      options: { serializeJournal: serializeCandidate },
    })
  if (input.kind === 'rotation' && isAutoRotation(op)) return buildKeyRotation(op, group)
  const before = group.state.keySchedule.epochAuthenticator.slice()
  const result =
    input.kind === 'invite'
      ? await commitInvite({ group, keyPackage: input.keyPackage, invite: input.invite })
      : input.kind === 'remove'
        ? await removeMember({
            group,
            leafIndex: input.leafIndex,
            ledgerEntries: input.ledgerEntries,
          })
        : input.kind === 'ledger'
          ? await commitLedgerEntries({ group, tokens: input.tokens })
          : await commitKeyRotation(group)
  const bodies = result.newGroup.ledgerTokens.filter((token) => !group.ledgerTokens.includes(token))
  return {
    commit: result.commitMessage,
    bodies,
    journal: serializeCandidate(result.newGroup),
    welcome:
      input.kind === 'invite' &&
      'welcomeMessage' in result &&
      result.welcomeMessage instanceof Uint8Array
        ? { bytes: result.welcomeMessage, recipients: [input.invite.recipientDID] }
        : null,
    incarnation,
    epoch: Number(group.epoch),
    authenticatorBefore: before,
    digest: digestAppliedCommit(result.commitMessage),
  }
}
function controlNow(configuration?: BuildConfiguration): number {
  if (configuration === undefined) return Date.now()
  return configuration.now + Math.max(0, Date.now() - (configuration.enteredAt ?? Date.now()))
}
class BuildRefused extends Error {
  #result: PrepareControlResult
  constructor(result: PrepareControlResult) {
    super('Control build refused')
    this.#result = result
  }
  get result(): PrepareControlResult {
    return this.#result
  }
}
export async function runSourceControlRead<TName extends keyof ControlCommands>(params: {
  coordinator: object
  binding: SourceBinding
  command: TName
  input: ControlCommands[TName]['input']
  reads: EntryReads
  source: AdoptionExpected
  scope: SourceCryptoScope
  configuration?: BuildConfiguration
}): Promise<ControlCommands[TName]['output']> {
  const registration = registrationFor(params.coordinator, params.binding.key)
  params.scope.assertLive()
  if (params.command.startsWith('control.validation.')) {
    const { id } = params.input as ControlCommands['control.validation.own']['input']
    const saved = (await params.reads.control(params.binding.key.incarnation)).commitOnce
    if (
      saved === null ||
      validationID(saved) !== id ||
      !sameStoredValue(decodeControlJournal(saved.journal).source.identity, params.source.identity)
    )
      throw new DisplacedGroupHandleError('Validation source is superseded')
  }
  const context = await registration.read(params.reads, params.scope)
  params.scope.assertLive()
  const input = copyControlInput(params.command, params.input)
  if (params.command === 'ledger.open') {
    const args = input as ControlCommands['ledger.open']['input']
    args[0].requestKey = await recoveryRequestKey(
      params.reads,
      params.binding,
      args[0].requestKey,
      {
        requestID: args[0].requestID,
      },
    )
  }
  const value = await runOwned(
    registration,
    context,
    params.binding,
    params.command,
    input,
    params.configuration,
  )
  params.scope.assertLive()
  return value
}
export async function runSourceControlEntry<TName extends keyof ControlCommands>(params: {
  coordinator: object
  binding: SourceBinding
  command: TName
  input: ControlCommands[TName]['input']
  configuration?: BuildConfiguration
  execution?: AdmissionExecution
  signal?: AbortSignal
}): Promise<ControlCommands[TName]['output']> {
  const registration = registrationFor(params.coordinator, params.binding.key)
  if (params.command === 'control.adoptRef') {
    const input = params.input as ControlCommands['control.adoptRef']['input']
    if (!input.write.mutationID) throw new TypeError('Adoption requires a mutation ID')
    if (input.write.expected?.occurrence === undefined)
      return 'moved' as ControlCommands[TName]['output']
    const saved = registration.candidates.get(input.candidate.id)
    if (saved === undefined) return 'moved' as ControlCommands[TName]['output']
    if (!sameStoredValue(saved.binding, params.binding))
      throw new DisplacedGroupHandleError('Control candidate binding is superseded')
    if (
      !sameStoredValue(saved.expected.key, input.expected.key) ||
      !sameStoredValue(saved.expected.identity, input.expected.identity)
    )
      return 'moved' as ControlCommands[TName]['output']
    const inspected = await registration.inspectAdoption(params.binding, saved, input)
    if (inspected !== 'current') return inspected as ControlCommands[TName]['output']
  }
  const savedReference =
    params.command === 'control.save'
      ? registration.builds.get((params.input as ControlCommands['control.save']['input']).id)
          ?.reference
      : undefined
  const notifications: Array<() => void> = []
  const created = new Set<string>()
  let result: { value: ControlCommands[TName]['output'] }
  try {
    const request = {
      signal: params.signal,
      source: params.command,
      binding: params.binding,
      prepare: (local: Parameters<Parameters<RegistryControlBatchEntry['run']>[0]['prepare']>[0]) =>
        runOwned(
          registration,
          registration.context(local),
          params.binding,
          params.command,
          params.input,
          params.configuration,
          created,
          (notify) => notifications.push(notify),
          local.execution,
        ),
    }
    if (params.execution !== undefined) setAdmissionExecution(request, params.execution)
    result = await registration.batch.run(request)
  } catch (error) {
    for (const id of created) discardBuild(registration, id)
    if (
      (params.command === 'control.processCommit' ||
        params.command === 'control.adopt' ||
        params.command === 'control.adoptRef') &&
      error instanceof EvictionRefused
    )
      return {
        applied: false,
        advanced: false,
        prerequisite: { kind: 'app-drain', report: error.report },
      } as ControlCommands[TName]['output']
    throw error
  }
  if (params.command === 'control.save') {
    const { id, frame } = params.input as ControlCommands['control.save']['input']
    if (
      (result.value as ControlCommands['control.save']['output']).kind === 'saved' &&
      savedReference !== undefined
    )
      registration.candidates.set(
        id,
        copyStoredValue({ ...savedReference, payloadDigest: toB64U(sha256(frame.payload)) }),
      )
    discardBuild(registration, id)
  }
  for (const notify of notifications) {
    try {
      notify()
    } catch {
      /* Proven adoption survives host notification failure. */
    }
  }
  return result.value
}
async function runOwned<TName extends keyof ControlCommands>(
  registration: Registration,
  context: SourceControlContext,
  binding: SourceBinding,
  command: TName,
  value: ControlCommands[TName]['input'],
  configuration?: BuildConfiguration,
  created?: Set<string>,
  deferNotifications?: (notify: () => void) => void,
  execution?: AdmissionExecution,
): Promise<ControlCommands[TName]['output']> {
  const input = copyControlInput(command, value)
  const { access, control } = context
  const native = await access.read((group) => nativePrimitives.get(group))
  let result: unknown
  if (command === 'control.processCommit') {
    if (configuration?.entrySlot === undefined)
      throw new TypeError('Missing owned commit entry slot')
    const commitInput = input as ManagedCommitInput
    result = await processOwnedCommit({
      access,
      admission: execution?.admission,
      control,
      identity: context.identity,
      entrySlot: configuration.entrySlot,
      entryLabel: configuration.entryLabel,
      commit: commitInput.commit,
      context: commitInput.context,
      deferNotifications,
      sourceScope: context.scope,
    })
  } else if (command === 'control.createInvite') {
    result = await access.read((group) =>
      createInvite({
        ...(input as ManagedInviteParams),
        group,
        identity: context.scope.authority(context.identity),
      }),
    )
  } else if (command === 'control.build' || command === 'control.revoke') {
    const { op } = input as ControlCommands['control.build']['input']
    const buildInput =
      command === 'control.revoke'
        ? {
            kind: 'revoke' as const,
            input: (input as ControlCommands['control.revoke']['input']).input,
          }
        : (input as ControlCommands['control.build']['input']).input
    let prepared: PreparedBuild | undefined
    let framed: Omit<ManagedBuiltFrame, 'id'> | undefined
    const builder = createStandaloneControlBuildPort({
      access,
      control,
      restoreCandidate: context.restoreCandidate,
      restoreSource: async (source) => {
        const state = decodeClientState(source.state)
        if (state === undefined) throw new TypeError('Invalid control source')
        const restored = await context.scope.call(() =>
          (native?.restoreSource ?? context.restorePermitSource ?? context.restoreSource)({
            ...source,
            state,
            options: context.options,
          }),
        )
        if (native !== undefined) return context.scope.protect(restored)
        return context.scope.protect(
          await GroupHandle.create({
            state: restored.state,
            credential: restored.credential,
            context: restored.context,
            ledger: restored.ledger,
            commitPolicy: restored.commitPolicy,
          }),
        )
      },
      build: (saved, group) =>
        context.scope.call(
          () =>
            native?.build(saved, buildInput, group) ??
            buildNative(saved, buildInput, group, binding.key.incarnation),
        ),
      rotate: (saved, group) =>
        context.scope.call(
          () =>
            native?.build(saved, buildInput, group) ??
            buildNative(saved, buildInput, group, binding.key.incarnation),
        ),
      now: () => controlNow(configuration),
      newID: () => crypto.randomUUID(),
      entryLabel: configuration?.entryLabel,
      runtime:
        configuration?.runtime === undefined
          ? undefined
          : context.scope.authority(configuration.runtime),
      saveBuilt: async (intent, built, expected) => {
        const journal = decodeControlJournal(built.journal)
        if (expected.identity === null || journal.candidateAuthenticator === undefined)
          throw new GroupStateConflictError('Control candidate identity required')
        prepared = {
          binding,
          intent,
          built,
          expected,
          reference: {
            binding,
            expected,
            digest: built.digest,
            journalDigest: toB64U(sha256(built.journal)),
            identity: {
              ...expected.key,
              epoch: expected.identity.epoch + 1,
              authenticator: copyBytes(journal.candidateAuthenticator),
            },
          },
        }
        return 'saved'
      },
    })
    const outcome = await builder.prepareBuild(op, async (built, entries) => {
      framed = { built: copyStoredValue(built), entries: copyStoredValue(entries) }
      return {
        payload: encodeHandshakeFrame({
          kind: HANDSHAKE_KIND.commit,
          payload: encodeCommitFrame({ commit: built.commit, sealedEntries: entries.sealed }),
        }),
        publishID: crypto.randomUUID(),
        expectedHead: null,
      }
    })
    if (outcome.kind !== 'saved' || prepared === undefined || framed === undefined) {
      const refused = new BuildRefused(outcome)
      if (configuration?.refusal !== undefined) configuration.refusal.error = refused
      throw refused
    }
    const id = crypto.randomUUID()
    registration.builds.set(id, prepared)
    created?.add(id)
    expireBuild(registration, id, prepared.intent.deadline - controlNow(configuration))
    result = { id, ...framed }
  } else if (command === 'control.save') {
    const { id, frame } = input as ControlCommands['control.save']['input']
    const prepared = registration.builds.get(id)
    if (prepared === undefined || !sameStoredValue(prepared.binding, binding))
      throw new DisplacedGroupHandleError('Unknown control preparation')
    if (controlNow(configuration) >= prepared.intent.deadline)
      return { kind: 'expired', operation: prepared.intent } as ControlCommands[TName]['output']
    if (context.saveBuilt === undefined)
      throw new GroupStateConflictError('Control save requires an entry')
    const saved = await context.saveBuilt(
      prepared.intent,
      { ...prepared.built, ...frame, payloadDigest: toB64U(sha256(frame.payload)) },
      prepared.expected,
      configuration?.mutationID ?? crypto.randomUUID(),
    )
    result = { kind: saved === 'saved' ? 'saved' : saved, operation: prepared.intent }
  } else if (command === 'control.restoreValidation') {
    const restored = await (
      native?.validation(configuration?.entryLabel) ??
      createControlValidationPort({
        identity: context.identity,
        options: context.options,
        restoreCandidate: context.restoreCandidate,
        restoreSource: context.restoreSource,
        assertNotTerminal: () => {
          access.admission()
        },
        entryLabel: configuration?.entryLabel,
      })
    ).restoreValidation(...(input as ControlCommands['control.restoreValidation']['input']))
    if (restored === null) result = null
    else {
      const built = (input as ControlCommands['control.restoreValidation']['input'])[0]
      const live = (await control.load()).commitOnce
      result =
        live === null || validationID(live) !== validationID(built)
          ? null
          : validationFacade(
              registration.adapter,
              validationID(live),
              restored.source,
              configuration?.entryLabel,
            )
    }
  } else if (command.startsWith('control.validation.')) {
    const { id, args } = input as ControlCommands['control.validation.frame']['input']
    const saved = (await control.load()).commitOnce
    if (saved === null || validationID(saved) !== id)
      throw new DisplacedGroupHandleError('Validation build is no longer live')
    const validation = await (
      native?.validation(configuration?.entryLabel) ??
      createControlValidationPort({
        identity: context.identity,
        options: context.options,
        restoreCandidate: context.restoreCandidate,
        restoreSource: context.restoreSource,
        entryLabel: configuration?.entryLabel,
      })
    ).restoreValidation(saved)
    if (validation === null) throw new DisplacedGroupHandleError('Validation journal unavailable')
    if (command === 'control.validation.header')
      result = await validation.readCommitHeader(
        ...(args as unknown as Parameters<ControlValidation['readCommitHeader']>),
      )
    else if (command === 'control.validation.own')
      result = await validation.verifyOwn(
        ...(args as unknown as Parameters<ControlValidation['verifyOwn']>),
      )
    else result = await validation.validateFrame(...args)
  } else if (command === 'control.adoptRef') {
    const { candidate, expected, write } = input as ControlCommands['control.adoptRef']['input']
    const saved = registration.candidates.get(candidate.id)
    if (saved === undefined || !sameStoredValue(saved.binding, binding))
      throw new DisplacedGroupHandleError('Unknown control candidate')
    if (
      !sameStoredValue(saved.expected.key, expected.key) ||
      !sameStoredValue(saved.expected.identity, expected.identity)
    )
      return 'moved' as ControlCommands[TName]['output']
    const { source: current, snapshot } = await access.readControl(async (scope) => ({
      source: scope.source,
      snapshot: await scope.loadControl(control),
    }))
    const slot = snapshot.commitOnce
    if (
      !sameStoredValue(current.identity, saved.expected.identity) ||
      slot === null ||
      slot.digest !== saved.digest ||
      slot.payloadDigest !== saved.payloadDigest ||
      toB64U(sha256(slot.journal)) !== saved.journalDigest
    )
      return 'moved' as ControlCommands[TName]['output']
    result = await createControlAdoptionPort({
      access,
      control,
      restoreCandidate: context.restoreCandidate,
    }).adopt(
      slot.journal,
      { ...expected, occurrence: write.expected?.occurrence } as Parameters<
        ControlAdoptionPort['adopt']
      >[1],
      write,
      execution?.admission,
    )
  } else if (command === 'control.adopt') {
    result = await createControlAdoptionPort({
      access,
      control,
      restoreCandidate: context.restoreCandidate,
    }).adopt(...(input as ControlCommands['control.adopt']['input']), execution?.admission)
  } else if (command === 'control.rotate') {
    const snapshot = await control.load()
    const admission = access.admission()
    result =
      !admission.admissible &&
      admission.reason === 'rotation-required' &&
      snapshot.operations.length === 0 &&
      snapshot.commitOnce === null &&
      snapshot.rejoin === null &&
      snapshot.controlHold === null &&
      controlSafetyHeld(snapshot) === null &&
      snapshot.spentSource?.epoch !== admission.epoch
        ? await access.readControl(async ({ source }) =>
            source.identity === null ? null : autoRotationRequest(source.identity),
          )
        : null
  } else if (command === 'control.header') {
    const [commit] = input as ControlCommands['control.header']['input']
    result = await access.read(async (group) => {
      const header = await group.readCommitHeader(commit)
      if (header === null) return null
      if (header.external !== true && header.committerDID !== undefined) {
        const index = group.findMemberLeafIndex(header.committerDID)
        if (index === undefined || !(await group.verifyCommitSignature(commit, index)))
          return { epoch: Number(header.epoch) }
      }
      return { ...header, epoch: Number(header.epoch) }
    })
  } else if (command === 'control.validateRecoveryCommit') {
    const [commit] = input as ControlCommands['control.validateRecoveryCommit']['input']
    result = await access.read((group) =>
      validateRecoveryCommit(group, commit, context.identity.id),
    )
  } else if (command === 'ledger.seal') {
    const [request] = input as ControlCommands['ledger.seal']['input']
    result = await access.read((group) =>
      sealLedger({ group, request: new TextDecoder().decode(request) }),
    )
  } else if (command === 'ledger.open') {
    const [{ sealed, requestID, requestKey: ephemeralPrivateKey }] =
      input as ControlCommands['ledger.open']['input']
    try {
      result = await access.read((group) =>
        openSealedLedger({ group, sealed, requestID, ephemeralPrivateKey }),
      )
    } catch (error) {
      if (!(error instanceof SealedLedgerError)) throw error
      result = null
    }
  } else if (command === 'ledger.bootstrap') {
    const [tokens] = input as ControlCommands['ledger.bootstrap']['input']
    result = await access.mutate(async (group, persist) => {
      let persisted = false
      try {
        await group.bootstrapLedger({
          tokens,
          persist: async (current, context) => {
            await persist(current, context)
            persisted = true
          },
        })
      } catch (error) {
        if (!persisted) throw error
      }
    })
  } else {
    throw new GroupStateConflictError(`Unregistered source control command: ${command}`)
  }
  return result as ControlCommands[TName]['output']
}
export function managedControlBuild(params: ManagedControlBuildParams): ControlBuildPort {
  const adapter = controlCommands(params.access)
  if (adapter === undefined) throw new TypeError('Managed builds require registry command access')
  return {
    async prepareBuild(operation, frame) {
      const op = copyStoredValue(operation)
      let built: ManagedBuiltFrame | undefined
      const refusal: { error?: BuildRefused } = {}
      try {
        // Both callbacks receive public data and run after the preceding owner has released.
        let framed: ControlFrameResult
        try {
          const input = await params.resolveBuild(copyStoredValue(op))
          built =
            input.kind === 'revoke'
              ? await adapter.execute(
                  'control.revoke',
                  { op, input: input.input },
                  {
                    now: params.now(),
                    entryLabel: params.entryLabel,
                    runtime: params.runtime,
                    refusal,
                  },
                )
              : await adapter.execute(
                  'control.build',
                  { op, input },
                  {
                    now: params.now(),
                    entryLabel: params.entryLabel,
                    runtime: params.runtime,
                    refusal,
                  },
                )
          framed = copyStoredValue(
            await frame(copyStoredValue(built.built), copyStoredValue(built.entries)),
          )
        } catch (error) {
          if (refusal.error !== undefined && error === refusal.error) return refusal.error.result
          if (isControlBuildRejection(error))
            return { kind: 'rejected', operation: op, reason: error.message }
          throw error
        }
        let delay = 100
        for (let attempt = 1; ; attempt++) {
          if (params.now() >= op.deadline) return { kind: 'expired', operation: op }
          try {
            return await adapter.execute(
              'control.save',
              { id: built.id, frame: framed },
              { now: params.now(), mutationID: params.newID() },
            )
          } catch (error) {
            if (!(error instanceof ControlWriteNotCommittedError) || attempt >= 8) throw error
            await new Promise<void>((resolve) => setTimeout(resolve, delay))
            delay = getRetryDelay(
              {
                maxAttempts: 1,
                backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
              },
              2,
            )
          }
        }
      } finally {
        if (built !== undefined) adapter.releaseBuild(built.id)
      }
    },
  }
}
