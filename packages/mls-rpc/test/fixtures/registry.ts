import { createIdentity, type OwnIdentity, randomIdentity } from '@kokuin/token'
import {
  type ControllerBinding,
  checkpointAuthHash,
  checkpointKeyHash,
  checkpointSignatureInput,
  commitKeyRotation,
  createGroup,
  createNobleCryptoProvider,
  decodeClientState,
  decodeEpochRosterFact,
  encodeClientState,
  encodeEpochCheckpoint,
  type GroupHandle,
  type GroupOptions,
  GroupRestoreError as InvalidCandidateError,
  nobleCryptoProvider,
  restoreGroup,
} from '@kumiai/mls'
import type { StoredRejoinRecord } from '@kumiai/rpc'
import {
  type AdoptionWrite,
  type AnchorSlot,
  asLogPosition,
  type ControlChanges,
  type ControlSlot,
  type ControlSnapshot,
  type HandlerCompletion,
  type LogPosition,
  type ManualRecoveryRecord,
  type OpenedAppHandler,
  type OpenedDeliveryContext,
  type WelcomeObligation,
} from '@kumiai/rpc'
import type { ForkNoticeFixture } from '@kumiai/rpc-conformance'
import { ed25519 } from '@noble/curves/ed25519.js'

import { createCheckpointService } from '../../src/checkpoint.js'
import { decodeControlJournal } from '../../src/control-journal.js'
import { controlBuildContexts } from '../../src/control-write-context.js'
import {
  bindEntryCapability,
  bindEntryReadsAttempt,
  coordinatorBinding,
  type EntryCapability,
  type EntryReads,
  entryCapability,
  entryReadsAttempt,
} from '../../src/entry-capability.js'
import {
  createManualRecoveryStore,
  type ManualRecoveryStore,
  saveManualRecovery,
} from '../../src/manual-recovery.js'
import { createGroupMLS, createLedgerEntrySlot } from '../../src/mls.js'
import {
  decodeStoredValue,
  physicalRecordKey,
  recordAAD,
  sealRecord,
  topicLocator,
} from '../../src/persistence-codec.js'
import type {
  AppOutboxEntry,
  AppSettlementObligation,
  DevicePackageAdapters,
  DevicePersistence,
  GroupBatchOptions,
  GroupKey,
  GroupRecoveryTrust,
  GroupStateRecord,
  GroupStores,
  MemoryStoreRows,
  MemoryTransaction,
  OwnershipContextPort,
  PackageUse,
  PendingAppFrame,
  PersistenceEvent,
  TransactionalGroupEffects,
} from '../../src/persistence-types.js'
import {
  type RegistryRecoveryCoordinator,
  registryRecoveryCoordinator,
} from '../../src/registry/recovery-coordinator.js'
import { serveRetiredObligations } from '../../src/registry/retired.js'
import { registryRetirement } from '../../src/registry/retirement.js'
import { readRecoverySource } from '../../src/registry/source.js'
import { controlCommands } from '../../src/registry/source-control-commands.js'
import type { SourceCryptoScope } from '../../src/registry/source-crypto-commands.js'
import { registrySourceExecutor } from '../../src/registry/source-executor.js'
import { scopedRecoveryEnvironment } from '../../src/registry/source-recovery-commands.js'
import { recoveryTrustFor } from '../../src/registry/trust.js'
import type {
  GroupHandleRegistry,
  ReadableGroupState,
  RegistryHandleAccess,
} from '../../src/registry/types.js'
import { type RecoveryEnvironment, registryOptions } from '../../src/registry/validation.js'
import { deferred } from '../../src/runtime.js'
import { createGroupSafety, type GroupSafety } from '../../src/safety.js'
import { gateRegistryMaintenance } from '../../src/testing.js'
import { createDeterministicAtRestCodec } from './at-rest.js'
import { createDevicePackages, provisionDevicePackage } from './device-packages.js'
import { manageRecoveryCandidate, switchRecovery } from './managed-recovery.js'
import { openedDeliveryContext } from './ownership-context.js'
import { createRealGroup, testGroupMLSDependencies, testHandleAccess } from './real-group.js'
import { registerUnmanagedFixtureRequest } from './recovery-request.js'
import {
  type CapturedRecoveryFixture,
  createRegistryRecovery,
  type LegacyRecoveryFixture,
} from './registry-recovery.js'
import { createFixtureRegistry } from './registry-restoration.js'
import { createRegistryWelcomeHistory, registryHandle } from './registry-welcome.js'
import { memoryModel, restoreMemoryControlHandle } from './sealed-memory-mls.js'
import { createStorageFixture, type RegistryStorageFixture } from './storage-persistence.js'
import { storageTranscript, writeInstallationCheckpoint } from './storage-seed.js'

export type RegistryRowSetup = {
  key: GroupKey
  state?: GroupStateRecord
  trust?: GroupRecoveryTrust
  control?: ControlChanges
  anchor?: AnchorSlot | null
  outbox?: Array<AppOutboxEntry>
  events?: Array<PersistenceEvent>
  settlements?: Array<{ seq: number; value: AppSettlementObligation }>
  manualRecoveries?: Array<ManualRecoveryRecord>
}
export type RegistryFixture = Omit<RegistryFixtureBase, 'reopen'> & {
  onRetirePrepared(key: GroupKey, hook: () => Promise<void>): () => void
  resolveRecoverySwitch: RegistryRecoveryCoordinator['resolveRecoverySwitch']
  manageRecoveryCandidate: typeof manageRecoveryCandidate
  registry: GroupHandleRegistry
  manualRecovery(): ManualRecoveryStore
  safety(): GroupSafety
  reopen(): Promise<RegistryFixture>
}
type WelcomeCandidate = 'exact' | 'alternate' | 'restored' | 'newer' | 'unusedOlder'
type RegistryWelcomeHistory = Record<WelcomeCandidate, GroupHandle> & {
  packageUses: Record<WelcomeCandidate, PackageUse>
}
export type RegistryFixtureBase = {
  device: DevicePersistence<MemoryTransaction>
  packages: DevicePackageAdapters
  packageUse(): Promise<PackageUse>
  identity: OwnIdentity
  environment: RecoveryEnvironment
  makeHandle(epoch: number, groupID?: string): Promise<GroupHandle>
  authenticator(handle: GroupHandle): Promise<Uint8Array>
  stateBytes(handle: GroupHandle): Uint8Array
  advanceSender(handle: GroupHandle): Promise<void>
  acceptedOrdinary(
    access: RegistryHandleAccess,
    options?: { accepted: boolean },
  ): ReturnType<typeof acceptedOrdinary>
  serveRetiredWelcomes(
    key: GroupKey,
    deliver: (welcome: WelcomeObligation) => Promise<void>,
  ): Promise<{ remaining: Array<string>; failures: Array<unknown> }>
  advance(handle: GroupHandle): Promise<GroupHandle>
  welcomeHistory(kind: PackageUse['kind']): Promise<RegistryWelcomeHistory>
  confirmedRecovery(
    sourceKey: GroupKey,
    options?: {
      confirm?: boolean
      missingLedger?: boolean
      format?: 'legacy' | 'captured'
      registry?: GroupHandleRegistry
    },
  ): Promise<LegacyRecoveryFixture | CapturedRecoveryFixture>
  installRows(rows: RegistryRowSetup): Promise<void>
  inspectRows(): Promise<MemoryStoreRows>
  corruptState(key: GroupKey, damage?: 'unreadable' | 'client-state' | 'identity'): Promise<void>
  removeStateBytes(key: GroupKey): Promise<void>
  corruptTrust(
    groupID: string,
    damage?: 'unreadable' | 'empty-spent' | 'missing-spent' | 'malformed-spent',
  ): Promise<void>
  removeTrust(groupID: string): Promise<void>
  failTrustReads(error: Error | null): void
  mutateMetadata(key: GroupKey, fn: (value: unknown) => unknown): Promise<void>
  holdColdPublication(groupID: string): { started: Promise<void>; release(): void }
  holdRestore(groupID: string): { started: Promise<void>; release(): void }
  holdProof(mutationID: string): { started: Promise<void>; release(): void }
  restores(): number
  restoreHostSender(groupID?: string): Promise<GroupHandle>
  restoreCount(groupID: string): number
  coldLoadCount(groupID: string): number
  overrideRestore(
    fn: (record: GroupStateRecord & { deleted: false; state: Uint8Array }) => Promise<GroupHandle>,
  ): void
  onPhase(
    phase:
      | 'before-work'
      | 'outcome'
      | 'retry'
      | 'prepare'
      | 'work'
      | 'effects'
      | 'finalise'
      | 'account'
      | 'proof'
      | 'hook',
    fn: () => void | Promise<void>,
  ): void
  constructPrepareStores(): GroupStores<MemoryTransaction>
  reopen(): Promise<RegistryFixtureBase>
  close(): Promise<void>
  armNextWorkFault(point: 'pending'): PendingFault & { mutationID: Promise<string>; disarm(): void }
  armNextWorkFault(point: 'after-first-write' | 'before-commit' | 'commit-then-reject'): {
    mutationID: Promise<string>
    disarm(): void
  }
  armWorkFault(mutationID: string, point: 'pending'): PendingFault
  armWorkFault(
    mutationID: string,
    point: 'after-first-write' | 'before-commit' | 'commit-then-reject',
  ): void
}
export type PendingFault = {
  rejected: Promise<void>
  finish(outcome: 'commit' | 'rollback'): Promise<void>
}

type FixtureParams = {
  identity?: OwnIdentity
  mode: 'real-mls' | 'double'
  setup: 'empty' | 'seeded'
  groupID: string
  options?: GroupOptions
  effects?: TransactionalGroupEffects<MemoryTransaction>
  openedDeliveryContext?: OwnershipContextPort | null
  deliverOpened?: (record: PendingAppFrame) => Promise<void>
  openedHandler?: (params: {
    key: GroupKey
    completion: HandlerCompletion<MemoryTransaction>
    openedDeliveryContext: OpenedDeliveryContext
  }) => OpenedAppHandler<MemoryTransaction>
  ownershipContext?: OwnershipContextPort
  backgroundMaintenance?: 'gated'
  batch?: GroupBatchOptions
}
type Hold = {
  started: ReturnType<typeof deferred<void>>
  released: ReturnType<typeof deferred<void>>
}

// The restore callback is fixture instrumentation, never a registry implementation.
const restorers = new WeakMap<
  RegistryFixtureBase,
  (record: GroupStateRecord & { deleted: false; state: Uint8Array }) => Promise<GroupHandle>
>()
const decryptObservers = new WeakMap<RegistryFixtureBase, (ciphertext: Uint8Array) => void>()
export function registryFixtureObserveDecrypts(
  fixture: RegistryFixtureBase,
  observe: (ciphertext: Uint8Array) => void,
): void {
  decryptObservers.set(fixture, observe)
}

const stagedDecryptObservers = new WeakMap<
  RegistryFixtureBase,
  (ciphertext: Uint8Array) => void | Promise<void>
>()
const restoredControlObservers = new WeakMap<RegistryFixtureBase, (handle: GroupHandle) => void>()

export function registryFixtureObserveRestoredControl(
  fixture: RegistryFixtureBase,
  observe: (handle: GroupHandle) => void,
): void {
  restoredControlObservers.set(fixture, observe)
}
export function registryFixtureObserveStagedDecrypts(
  fixture: RegistryFixtureBase,
  observe: (ciphertext: Uint8Array) => void | Promise<void>,
): void {
  stagedDecryptObservers.set(fixture, observe)
}

const markerWriters = new WeakMap<RegistryFixtureBase, RegistryStorageFixture['forceOwnerMarker']>()
const rowRemovers = new WeakMap<RegistryFixtureBase, RegistryStorageFixture['deleteCommittedRow']>()

const sourceDiagnostics = new WeakMap<
  RegistryFixtureBase,
  Pick<RegistryStorageFixture, 'failStop' | 'transactionCount' | 'pauseBarrier'>
>()
export function registryFixtureSourceDiagnostics(fixture: RegistryFixtureBase) {
  const diagnostics = sourceDiagnostics.get(fixture)
  if (diagnostics === undefined) throw new Error('Missing source diagnostics')
  return diagnostics
}
const codecObservers = new WeakMap<RegistryFixtureBase, RegistryStorageFixture['observeCodec']>()
export function registryFixtureObserveCodec(
  fixture: RegistryFixtureBase,
  observe: Parameters<RegistryStorageFixture['observeCodec']>[0],
): void {
  const register = codecObservers.get(fixture)
  if (register === undefined) throw new Error('Missing codec observer')
  register(observe)
}

const sealFaults = new WeakMap<RegistryFixtureBase, (error?: Error) => void>()
export function failRegistrySeal(fixture: RegistryFixtureBase, error: Error): void {
  const fail = sealFaults.get(fixture)
  if (fail === undefined) throw new Error('Missing codec fault control')
  fail(error)
}

// Counts trust reads through entry reads; coordinator observation reads are excluded.
const trustReadCounters = new WeakMap<RegistryFixtureBase, () => number>()
export function registryFixtureTrustReads(fixture: RegistryFixtureBase): number {
  const count = trustReadCounters.get(fixture)
  if (count === undefined) throw new Error('Missing trust read counter')
  return count()
}

type ControlMutator = (
  key: GroupKey,
  mutate: (snapshot: ControlSnapshot) => ControlSnapshot,
) => Promise<void>
const controlMutators = new WeakMap<RegistryFixtureBase, ControlMutator>()
export function registryFixtureMutateControl(
  fixture: RegistryFixtureBase,
  ...args: Parameters<ControlMutator>
): Promise<void> {
  const mutate = controlMutators.get(fixture)
  if (mutate === undefined) throw new Error('Unknown registry fixture')
  return mutate(...args)
}

type AppCursorMutator = (key: GroupKey, topicID: string, position: string) => Promise<void>
const appCursorMutators = new WeakMap<RegistryFixtureBase, AppCursorMutator>()
export function registryFixtureMutateAppCursor(
  fixture: RegistryFixtureBase,
  ...args: Parameters<AppCursorMutator>
): Promise<void> {
  const mutate = appCursorMutators.get(fixture)
  if (mutate === undefined) throw new Error('Unknown registry fixture')
  return mutate(...args)
}

const stateRepairers = new WeakMap<
  RegistryFixtureBase,
  (key: GroupKey, record: GroupStateRecord) => Promise<void>
>()
export async function registryFixtureRepairState(
  fixture: RegistryFixtureBase,
  key: GroupKey,
  record: GroupStateRecord,
): Promise<void> {
  const repair = stateRepairers.get(fixture)
  if (repair === undefined) throw new Error('Missing fixture state repair')
  await repair(key, record)
}
const stateVersionBumpers = new WeakMap<RegistryFixtureBase, (key: GroupKey) => Promise<void>>()
export function registryFixtureBumpStateVersion(
  fixture: RegistryFixtureBase,
  key: GroupKey,
): Promise<void> {
  const bump = stateVersionBumpers.get(fixture)
  if (bump === undefined) throw new Error('Unknown registry fixture')
  return bump(key)
}

const controlCorrupters = new WeakMap<RegistryFixtureBase, (key: GroupKey) => Promise<void>>()
type CapturedFixtureState = { keys: Set<string>; handles: WeakSet<GroupHandle> }
const capturedStates = new WeakMap<RegistryFixtureBase, CapturedFixtureState>()
export function retainCapturedDestination(
  fixture: RegistryFixtureBase,
  recovery: { candidate?: GroupHandle; source: { key: GroupKey } },
) {
  const retained = capturedStates.get(fixture)
  if (retained === undefined) throw new Error('Missing captured fixture state')
  retained.keys.add(
    JSON.stringify([recovery.source.key.groupID, recovery.source.key.incarnation + 1]),
  )
  if (recovery.candidate !== undefined) retained.handles.add(recovery.candidate)
}

const fixtureRegistries = new WeakMap<RegistryFixtureBase, () => GroupHandleRegistry>()
export async function registerFixtureRequest(
  fixture: RegistryFixtureBase,
  record: StoredRejoinRecord,
  registry = fixtureRegistries.get(fixture)?.(),
): Promise<void> {
  if (registry === undefined) throw new Error('Missing fixture registry')
  await registerUnmanagedFixtureRequest(registry, fixture.device.groups, record)
}

export async function registryFixtureCapturedRecovery(
  fixture: RegistryFixtureBase,
  sourceKey: GroupKey,
  options?: {
    registry?: GroupHandleRegistry
    confirm?: boolean
    missingLedger?: boolean
    responder?: { identity: OwnIdentity; group: GroupHandle }
    lineage?: Array<Uint8Array>
  },
): Promise<CapturedRecoveryFixture> {
  const stored = await fixture.device.groups.loadState(sourceKey)
  if (stored === null || stored.deleted || stored.state === null)
    throw new Error('Missing recovery source')
  const result = await createRegistryRecovery({
    mode: 'real-mls',
    format: 'captured',
    identity: fixture.identity,
    options: fixture.environment.options,
    source: await registryFixtureRestore(fixture)({ ...stored, state: stored.state }),
    sourceKey,
    recoverySource: await registryFixtureRecoverySource(fixture, sourceKey),
    missingLedger: options?.missingLedger,
    responder: options?.responder,
    lineage: options?.lineage,
  })
  await registerFixtureRequest(fixture, result.record, options?.registry)
  retainCapturedDestination(fixture, result)
  if (options?.confirm) {
    await fixture.installRows({ key: sourceKey, control: { putRejoin: result.record } })
    return { ...result, source: await registryFixtureRecoverySource(fixture, sourceKey) }
  }
  return result
}

export async function registryFixtureRecoverySource(fixture: RegistryFixtureBase, key: GroupKey) {
  const capability = entryCapability(fixture.device.groups)
  if (capability === null) throw new Error('Missing registry capability')
  const source = await capability.read(key.groupID, (reads) =>
    readRecoverySource(reads, key.groupID),
  )
  if (source.key.incarnation !== key.incarnation) throw new Error('Displaced fixture source')
  return source
}

export async function registryFixtureCorruptControl(fixture: RegistryFixtureBase, key: GroupKey) {
  const corrupt = controlCorrupters.get(fixture)
  if (corrupt === undefined) throw new Error('Missing control corruption helper')
  await fixture.device.groups.ports(key).control.apply({}, crypto.randomUUID())
  await corrupt(key)
}

export async function registryFixtureRemoveBranchCoverage(
  fixture: RegistryFixtureBase,
  key: GroupKey,
): Promise<void> {
  const remove = rowRemovers.get(fixture)
  if (remove === undefined) throw new Error('Missing row removal helper')
  await remove(
    'checkpoints',
    physicalRecordKey({
      groupID: key.groupID,
      incarnation: null,
      namespace: 'checkpoints',
      recordID: JSON.stringify(['branch-coverage', key.incarnation]),
    }),
  )
}

export async function registryFixtureRemoveTrust(fixture: RegistryFixtureBase, groupID: string) {
  const remove = rowRemovers.get(fixture)
  if (remove === undefined) throw new Error('Missing row removal helper')
  await remove(
    'trust',
    physicalRecordKey({ groupID, incarnation: null, namespace: 'trust', recordID: 'current' }),
  )
}

export async function registryFixtureRemoveMetadata(
  fixture: RegistryFixtureBase,
  key: GroupKey,
): Promise<void> {
  const remove = rowRemovers.get(fixture)
  if (remove === undefined) throw new Error('Unknown registry fixture')
  await remove(
    'meta',
    physicalRecordKey({ ...key, namespace: 'meta', recordID: JSON.stringify(['state-version']) }),
  )
}
export function registryFixtureRestore(fixture: RegistryFixtureBase) {
  const restore = restorers.get(fixture)
  if (restore === undefined) throw new Error('Unknown registry fixture')
  return restore
}

export function registryFixtureRetirement(registry: GroupHandleRegistry) {
  return registryRetirement(registry)
}

export function registryFixtureForceOwnerMarker(
  fixture: RegistryFixtureBase,
  ...args: Parameters<RegistryStorageFixture['forceOwnerMarker']>
): Promise<void> {
  const write = markerWriters.get(fixture)
  if (write === undefined) throw new Error('Unknown registry fixture')
  return write(...args)
}

export function registryFixtureObserve(
  fixture: RegistryFixtureBase,
  ...args: Parameters<EntryCapability<MemoryTransaction>['observe']>
): () => void {
  const capability = entryCapability(fixture.device.groups)
  if (capability === null) throw new Error('Unknown registry fixture capability')
  return capability.observe(...args)
}

export async function registryFixtureSafetyParams(fixture: RegistryFixture) {
  const handle = await fixture.makeHandle(0)
  return {
    registry: fixture.registry,
    persistence: fixture.device.groups,
    mls: createGroupMLS({
      ...testGroupMLSDependencies(
        testHandleAccess({
          key: { groupID: handle.groupID, incarnation: 1 },
          handle: () => handle,
          adopt: () => {},
        }),
      ),
      identity: fixture.identity,
      entrySlot: createLedgerEntrySlot(),
    }),
    resolveTarget: async () => {
      throw new Error('Unexpected target resolution')
    },
  }
}

export async function registryFixtureSafety(fixture: RegistryFixture): Promise<GroupSafety> {
  return fixture.safety()
}

export function createGatedRegistryFixture(params: FixtureParams): Promise<RegistryFixture> {
  return createRegistryFixture({ ...params, backgroundMaintenance: 'gated' })
}

export async function createRegistryFixture(params: FixtureParams): Promise<RegistryFixture> {
  return assemble(params, params.identity ?? randomIdentity())
}

async function assemble(
  params: FixtureParams,
  identity: OwnIdentity,
  rows?: MemoryStoreRows,
  captured: CapturedFixtureState = { keys: new Set(), handles: new WeakSet() },
): Promise<RegistryFixture> {
  const environment: RecoveryEnvironment = {
    identity,
    options: registryOptions({
      ...params.options,
      cryptoProvider:
        params.options?.cryptoProvider ??
        (params.options?.crypto === undefined
          ? nobleCryptoProvider
          : createNobleCryptoProvider({ crypto: params.options.crypto })),
    }),
  }
  const storage = await createStorageFixture({
    id: params.groupID,
    mode: params.mode,
    identity,
    setup: 'empty',
    rows,
    effects: params.effects,
    ownershipContext: params.ownershipContext,
  })
  const packageStore = storage.ports.packageStores('source').ordinary
  const retainedPackage = (await packageStore.list(identity.id))[0]
  let packageUse: PackageUse | null =
    retainedPackage === undefined
      ? rows !== undefined
        ? null
        : await provisionDevicePackage({
            device: storage.ports.device,
            options: environment.options,
            identity,
            sourceID: 'source',
            kind: 'ordinary',
          })
      : { sourceID: 'source', ref: retainedPackage.ref, kind: 'ordinary' }
  let beforeWork: (() => void | Promise<void>) | undefined
  const key = { groupID: params.groupID, incarnation: 1 }
  const restoreHolds = new Map<string, Hold>()
  const publicationHolds = new Map<string, Hold>()
  const counts = new Map<string, number>()
  const coldCounts = new Map<string, number>()
  let override:
    | ((record: GroupStateRecord & { deleted: false; state: Uint8Array }) => Promise<GroupHandle>)
    | undefined
  let closed = false
  let owner: GroupHandleRegistry | undefined
  let safetyMLS: ReturnType<typeof createGroupMLS>
  let trustReadFailure: Error | null = null
  let trustReads = 0
  async function restore(
    record: GroupStateRecord & { deleted: false; state: Uint8Array },
    scope?: SourceCryptoScope,
  ): Promise<GroupHandle> {
    if (closed) throw new Error('Closed registry fixture')
    counts.set(record.groupID, (counts.get(record.groupID) ?? 0) + 1)
    const hold = restoreHolds.get(record.groupID)
    if (hold !== undefined) {
      hold.started.resolve()
      await hold.released.promise
      restoreHolds.delete(record.groupID)
    }
    if (override !== undefined) return override(record)
    const state = decodeClientState(record.state)
    if (state === undefined) throw new Error('Invalid fixture state')
    const real =
      params.mode === 'real-mls' ||
      captured.keys.has(JSON.stringify([record.groupID, record.incarnation]))
    const handle = await (real ? restoreGroup : restoreMemoryControlHandle)({
      state,
      credential: record.credential,
      ledgerEntries: record.ledger,
      options:
        scope === undefined
          ? environment.options
          : scopedRecoveryEnvironment(environment, scope).options,
    })
    if (real) captured.handles.add(handle)
    const observe = decryptObservers.get(fixture)
    if (observe !== undefined) {
      const decrypt = handle.decrypt.bind(handle)
      handle.decrypt = ({ message: ciphertext, ...options }) => {
        observe(ciphertext)
        return decrypt({ message: ciphertext, ...options })
      }
    }
    const stagedObserver = stagedDecryptObservers.get(fixture)
    if (stagedObserver !== undefined) {
      const decryptStaged = handle.decryptStaged.bind(handle)
      handle.decryptStaged = async (...args) => {
        const result = await decryptStaged(...args)
        await stagedObserver(args[0].message)
        return result
      }
    }
    restoredControlObservers.get(fixture)?.(handle)
    return handle
  }
  function hold(map: Map<string, Hold>, id: string) {
    if (map.has(id)) throw new Error('Already held')
    const value = { started: deferred<void>(), released: deferred<void>() }
    map.set(id, value)
    return { started: value.started.promise, release: () => value.released.resolve() }
  }
  const fixture: RegistryFixture = {
    get registry() {
      if (closed) throw new Error('Closed registry fixture')
      if (owner !== undefined) return owner
      owner = createFixtureRegistry({
        persistence: fixture.device,
        batch: params.batch,
        providerID: fixture.device.providerID,
        packages: fixture.packages,
        openedDeliveryContext:
          params.openedDeliveryContext === null
            ? undefined
            : (params.openedDeliveryContext ?? openedDeliveryContext),
        ...(params.openedHandler === undefined
          ? { deliverOpened: params.deliverOpened }
          : { openedHandler: params.openedHandler }),
        recovery: environment,
        restore: (record) => {
          coldCounts.set(record.groupID, (coldCounts.get(record.groupID) ?? 0) + 1)
          return restore(record)
        },
        restoreCandidate: (bytes) => restoreHost(fixture, bytes),
      })
      const executor = registrySourceExecutor(owner).executor
      const execute = executor.execute.bind(executor)
      executor.execute = async (...args) => {
        const groupID = args[0].binding.key.groupID
        const before = coldCounts.get(groupID) ?? 0
        const result = await execute(...args)
        const held = args[0].command === 'source.load' ? publicationHolds.get(groupID) : undefined
        if (held !== undefined && (coldCounts.get(groupID) ?? 0) > before) {
          publicationHolds.delete(groupID)
          held.started.resolve()
          await held.released.promise
        }
        return result
      }
      if (params.backgroundMaintenance === 'gated') gateRegistryMaintenance(owner)
      return owner
    },
    device: storage.ports.device,
    packages: createDevicePackages(storage.ports.device, [
      { sourceID: 'source', kind: 'ordinary' },
      { sourceID: 'registry-welcome', kind: 'ordinary' },
      { sourceID: 'registry-welcome-last-resort', kind: 'last-resort' },
    ]),
    packageUse: async () => {
      packageUse ??= await provisionDevicePackage({
        device: fixture.device,
        options: environment.options,
        identity,
        sourceID: 'source',
        kind: 'ordinary',
      })
      return { ...packageUse }
    },
    manualRecovery: () =>
      createManualRecoveryStore({
        registry: fixture.registry,
        persistence: fixture.device.groups,
        key,
      }),
    safety: () =>
      createGroupSafety({
        registry: fixture.registry,
        persistence: fixture.device.groups,
        mls: safetyMLS,
        resolveTarget: async () => {
          throw new Error('Unexpected target resolution')
        },
      }),
    identity,
    environment,
    async makeHandle(epoch, groupID = params.groupID) {
      if (!Number.isSafeInteger(epoch) || epoch < 0) throw new Error('Invalid fixture epoch')
      let handle = (await createGroup({ identity, groupID, ...environment.options })).group
      while (Number(handle.epoch) < epoch) handle = (await commitKeyRotation(handle)).newGroup
      return registryHandle({ mode: params.mode, handle, options: environment.options })
    },
    stateBytes: (handle) => encodeClientState(handle.state),
    async advanceSender(handle) {
      await handle.encrypt({ plaintext: new Uint8Array([9]) })
    },
    async authenticator(handle) {
      return handle.state.keySchedule.epochAuthenticator.slice()
    },
    acceptedOrdinary: (access, options) => acceptedOrdinary(fixture, access, options),
    serveRetiredWelcomes: (key, deliverWelcome) =>
      serveRetiredObligations({ persistence: fixture.device.groups, key, deliverWelcome }),
    async advance(handle) {
      if (params.mode === 'real-mls' || captured.handles.has(handle)) {
        const state = decodeClientState(encodeClientState(handle.state))
        if (state === undefined) throw new Error('Invalid source')
        const bare = await restoreGroup({
          state,
          credential: handle.credential,
          ledgerEntries: handle.ledgerTokens,
          options: environment.options,
        })
        const advanced = (await commitKeyRotation(bare)).newGroup
        captured.handles.add(advanced)
        return advanced
      }
      const candidate = await restoreMemoryControlHandle({
        state: structuredClone(handle.state),
        credential: handle.credential,
        ledgerEntries: handle.ledgerTokens,
        options: environment.options,
      })
      const model = memoryModel(candidate)
      await model.adopt(model.buildCommit([]))
      return candidate
    },
    async welcomeHistory(kind) {
      const { history, bundles } = await createRegistryWelcomeHistory({
        ...params,
        identity,
        options: environment.options,
        kind,
      })
      for (const bundle of bundles)
        await provisionDevicePackage({
          device: fixture.device,
          options: environment.options,
          identity,
          sourceID: history.packageUses.exact.sourceID,
          kind,
          bundle,
        })
      return history
    },
    manageRecoveryCandidate,
    onRetirePrepared: (key, hook) => registryRetirement(fixture.registry).onPrepared(key, hook),
    resolveRecoverySwitch: (record) =>
      registryRecoveryCoordinator(fixture.registry).resolveRecoverySwitch(record),
    async confirmedRecovery(sourceKey, options) {
      const record = await fixture.device.groups.loadState(sourceKey)
      if (record === null || record.deleted || record.state === null)
        throw new Error('Missing recovery source')
      const source = await restore({ ...record, state: record.state })
      const common = {
        ...params,
        identity,
        options: environment.options,
        source,
        sourceKey,
        sourceTrust: (await fixture.device.groups.loadTrust(sourceKey.groupID)) ?? undefined,
        missingLedger: options?.missingLedger,
      }
      const result =
        options?.format === 'legacy'
          ? await createRegistryRecovery({ ...common, format: 'legacy' })
          : await createRegistryRecovery({
              ...common,
              format: 'captured',
              recoverySource: await registryFixtureRecoverySource(fixture, sourceKey),
            })
      await registerFixtureRequest(fixture, result.record, options?.registry)
      if ('format' in result.record) retainCapturedDestination(fixture, result)
      if (!options?.confirm) return result
      const trust = await fixture.device.groups.loadTrust(sourceKey.groupID)
      await fixture.installRows({
        key: sourceKey,
        ...(options?.missingLedger && trust !== null && !('format' in result.record)
          ? {
              state: { ...record, version: record.version + 1, ledger: result.record.ledgerBefore },
              trust: { ...trust, ledger: result.record.ledgerBefore },
            }
          : {}),
        control: { putRejoin: result.record },
      })
      const capability = entryCapability(fixture.device.groups)
      if (capability === null) throw new Error('Missing registry capability')
      return {
        ...result,
        source: await capability.read(sourceKey.groupID, (reads) =>
          readRecoverySource(reads, sourceKey.groupID),
        ),
      }
    },
    async installRows(setup) {
      for (const manual of setup.manualRecoveries ?? []) {
        if (manual.attempt !== null)
          await storage.seedClonedRecoveryRequest(manual.attempt, `manual:${manual.id}`)
      }
      const mutationID = crypto.randomUUID()
      if (capability === null) throw new Error('Missing registry capability')
      // Fixture writes bypass production-call instrumentation.
      await capability.run(
        { groupID: setup.key.groupID, mutationID },
        async (reads, closing) => {
          const lifetime = await reads.lifetime()
          const initial =
            lifetime === null
              ? {
                  groupID: setup.key.groupID,
                  latestIncarnation: setup.key.incarnation,
                  activeIncarnation: setup.key.incarnation,
                  revision: 1,
                  mutationID,
                  restorePending: false,
                }
              : null
          const prepared = { expected: lifetime, value: { lifetime: initial, setup } }
          if (
            setup.state !== undefined &&
            !setup.state.deleted &&
            setup.state.terminal &&
            !(await reads.metadata(setup.key.incarnation))?.terminal
          )
            return closing.freeze({
              source: setup.key,
              reason: 'terminal',
              prepared,
              domain: { states: [setup.state], lifetime: null },
            })
          return prepared
        },
        async (stores, prepared) => {
          const { setup } = prepared
          if (prepared.lifetime !== null) await stores.lifetime.save(prepared.lifetime)
          const target = stores.incarnation(setup.key.incarnation)
          if (setup.state !== undefined) await target.state.save(setup.state)
          if (setup.trust !== undefined) await stores.trust.save(setup.trust)
          if (setup.state !== undefined && !setup.state.deleted && setup.trust !== undefined)
            await writeInstallationCheckpoint(stores, {
              key: setup.key,
              confirmedTranscriptHash: storageTranscript(setup.state.state),
              mutationID,
              stateVersion: setup.state.version,
            })
          if (setup.control !== undefined) {
            const slot = setup.control.commitOnce
            if (slot != null && (await target.control.load()).commitOnce === null) {
              const state = await target.state.load()
              if (state === null || state.deleted) throw new Error('Missing slot source')
              controlBuildContexts.set(stores.tx, {
                kind: 'build',
                source: {
                  key: setup.key,
                  stateVersion: state.version,
                  identity: {
                    ...setup.key,
                    epoch: state.epoch,
                    authenticator: state.epochAuthenticator,
                  },
                },
                queueHeadID: slot.opID,
                checkpoint: slot.head,
              })
            }
            try {
              await target.control.apply(setup.control, mutationID)
            } finally {
              controlBuildContexts.delete(stores.tx)
            }
          }
          if (setup.anchor !== undefined) await target.anchor.save(setup.anchor)
          if (setup.outbox !== undefined) await target.outbox.put(setup.outbox)
          if (setup.events !== undefined) await target.meta.putEvents(setup.events)
          for (const value of setup.settlements ?? [])
            await target.meta.putSettlement(value.seq, value.value)
          for (const record of setup.manualRecoveries ?? [])
            await saveManualRecovery(stores, record)
        },
      )
    },
    inspectRows: storage.inspectRows,
    async corruptState(target, damage = 'unreadable') {
      if (damage === 'unreadable') {
        await corrupt(storage, 'state', target)
        return
      }
      const record = await fixture.device.groups.loadState(target)
      if (record === null || record.deleted || record.state === null)
        throw new Error('Missing fixture state')
      const client = decodeClientState(record.state)
      if (client === undefined) throw new Error('Invalid fixture state')
      client.groupContext.epoch += 1n
      const state = damage === 'client-state' ? new Uint8Array([0]) : encodeClientState(client)
      const location = { ...target, namespace: 'state', recordID: 'current' }
      const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
      const bytes = await sealRecord(codec, location, { ...record, state })
      await storage.mutateStoredRecord('state', physicalRecordKey(location), () => bytes)
    },
    async removeStateBytes(target) {
      await storage.deleteCommittedRow(
        'state',
        physicalRecordKey({ ...target, namespace: 'state', recordID: 'current' }),
      )
    },
    async corruptTrust(groupID, damage = 'unreadable') {
      if (damage === 'unreadable') {
        await corrupt(storage, 'trust', { groupID, incarnation: null })
        return
      }
      const trust = await fixture.device.groups.loadTrust(groupID)
      if (trust === null) throw new Error('Missing retained trust')
      const location = { groupID, incarnation: null, namespace: 'trust', recordID: 'current' }
      const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
      const bytes = await sealRecord(codec, location, {
        ...trust,
        spentEpochAuthenticators:
          damage === 'missing-spent' ? undefined : damage === 'malformed-spent' ? [null] : [],
      })
      // Physical damage bypasses the domain's monotonic spent-set guard.
      await storage.mutateStoredRecord('trust', physicalRecordKey(location), () => bytes)
    },
    async removeTrust(groupID) {
      await storage.deleteCommittedRow(
        'trust',
        physicalRecordKey({ groupID, incarnation: null, namespace: 'trust', recordID: 'current' }),
      )
    },
    failTrustReads: (error) => {
      trustReadFailure = error
    },
    mutateMetadata: storage.mutateMetadata,
    holdColdPublication: (groupID) => hold(publicationHolds, groupID),
    holdRestore: (groupID) => hold(restoreHolds, groupID),
    holdProof: storage.holdProof,
    restores: () => [...counts.values()].reduce((sum, count) => sum + count, 0),
    restoreHostSender: (groupID = params.groupID) =>
      (async () => {
        const lifetime = await fixture.device.groups.load(groupID)
        const record =
          lifetime?.activeIncarnation == null
            ? null
            : await fixture.device.groups.loadState({
                groupID,
                incarnation: lifetime.activeIncarnation,
              })
        if (record === null || record.deleted || record.state === null)
          throw new Error('Missing host state')
        return restore({ ...record, state: record.state })
      })(),
    restoreCount: (groupID) => counts.get(groupID) ?? 0,
    coldLoadCount: (groupID) => coldCounts.get(groupID) ?? 0,
    overrideRestore: (fn) => {
      override = fn
    },
    onPhase: (phase, fn) => {
      if (phase === 'before-work') beforeWork = fn
      else storage.onPhase(phase, fn)
    },
    constructPrepareStores: () => storage.constructPrepareStores(key),
    async reopen() {
      await owner?.dispose()
      owner = undefined
      await storage.reopen()
      const committed = await storage.inspectRows()
      await fixture.close()
      return assemble({ ...params, setup: 'empty' }, identity, committed, captured)
    },
    async close() {
      if (closed) return
      await owner?.dispose()
      owner = undefined
      closed = true
      for (const value of restoreHolds.values()) value.released.resolve()
      restoreHolds.clear()
      for (const value of publicationHolds.values()) value.released.resolve()
      publicationHolds.clear()
      override = undefined
      counts.clear()
      coldCounts.clear()
      await storage.close()
    },
    armNextWorkFault: storage.armNextWorkFault,
    armWorkFault: storage.armWorkFault,
  }
  // Hold a restored Read result after owner release, before registry publication.
  const capability = entryCapability(fixture.device.groups)
  const binding = coordinatorBinding(fixture.device.groups)
  if (capability === null || binding === null) throw new Error('Missing fixture binding')
  function faultReads(reads: EntryReads): EntryReads {
    const wrapped = {
      ...reads,
      trust: async () => {
        trustReads++
        if (trustReadFailure !== null) throw trustReadFailure
        return reads.trust()
      },
    }
    bindEntryReadsAttempt(wrapped, entryReadsAttempt(reads))
    return wrapped
  }
  bindEntryCapability({
    persistence: fixture.device.groups,
    coordinatorBinding: binding,
    capability: {
      ...capability,
      async read(groupID, fn) {
        return await capability.read(groupID, (reads) => fn(faultReads(reads)))
      },
      run: (request, prepare, work, effects) => {
        return capability.run(
          request,
          async (reads, closing) => {
            const prepared = await prepare(faultReads(reads), closing)
            const fault = beforeWork
            beforeWork = undefined
            await fault?.()
            return prepared
          },
          (stores, prepared) => {
            return work(
              {
                ...stores,
                trust: {
                  ...stores.trust,
                  load: async () => {
                    if (trustReadFailure !== null) throw trustReadFailure
                    return stores.trust.load()
                  },
                },
              },
              prepared,
            )
          },
          effects,
        )
      },
    },
  })
  fixtureRegistries.set(fixture, () => fixture.registry)
  restorers.set(fixture, restore)
  codecObservers.set(fixture, storage.observeCodec)
  sealFaults.set(fixture, storage.failNextSeal)
  trustReadCounters.set(fixture, () => trustReads)
  capturedStates.set(fixture, captured)
  sourceDiagnostics.set(fixture, storage)
  markerWriters.set(fixture, storage.forceOwnerMarker)
  rowRemovers.set(fixture, storage.deleteCommittedRow)
  stateRepairers.set(fixture, async (target, record) => {
    const location = { ...target, namespace: 'state', recordID: 'current' }
    const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
    const bytes = await sealRecord(codec, location, record)
    await storage.mutateStoredRecord('state', physicalRecordKey(location), () => bytes)
  })
  stateVersionBumpers.set(fixture, async (key) => {
    const location = { ...key, namespace: 'state', recordID: 'current' }
    const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
    const raw = (await storage.inspectRawBytes()).find(
      (row) => row.namespace === 'state' && row.key === physicalRecordKey(location),
    )
    if (raw === undefined) throw new Error('Missing fixture state')
    const record = decodeStoredValue(
      await codec.open(raw.bytes, recordAAD(location)),
    ) as GroupStateRecord
    const bytes = await sealRecord(codec, location, { ...record, version: record.version + 1 })
    await storage.mutateStoredRecord('state', physicalRecordKey(location), () => bytes)
    await fixture.mutateMetadata(key, (value) => ({
      ...(value as object),
      version: record.version + 1,
    }))
  })
  appCursorMutators.set(fixture, async (key, topicID, position) => {
    const location = { ...key, namespace: 'cursor', recordID: await topicLocator(topicID) }
    const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
    const bytes = await sealRecord(codec, location, { topicID, position })
    await storage.mutateStoredRecord('cursor', physicalRecordKey(location), () => bytes)
  })
  controlMutators.set(fixture, async (target, mutate) => {
    const control = fixture.device.groups.ports(target).control
    const location = { ...target, namespace: 'control', recordID: 'current' }
    const codec = createDeterministicAtRestCodec({ key: new Uint8Array(32).fill(98) })
    const bytes = await sealRecord(codec, location, {
      snapshot: mutate(await control.load()),
      mutationID: await control.lastMutation(),
    })
    await storage.mutateStoredRecord('control', physicalRecordKey(location), () => bytes)
  })
  const safetyHandle = await fixture.makeHandle(0)
  safetyMLS = createGroupMLS({
    ...testGroupMLSDependencies(
      testHandleAccess({
        key,
        handle: () => safetyHandle,
        adopt: () => {},
      }),
    ),
    identity,
    entrySlot: createLedgerEntrySlot(),
  })
  if (params.setup === 'seeded' && rows === undefined) {
    const handle = await fixture.makeHandle(0)
    await fixture.installRows({
      key,
      state: {
        ...key,
        version: 1,
        deleted: false,
        terminal: false,
        epoch: Number(handle.epoch),
        epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
        state: encodeClientState(handle.state),
        credential: handle.credential,
        ledger: handle.ledgerTokens,
        senderHWM: 0,
      },
      trust: recoveryTrustFor(handle, key, null),
    })
  }
  // Diagnostic enumeration must not construct a second live registry.
  controlCorrupters.set(fixture, (key) => corrupt(storage, 'control', key))
  Object.defineProperty(fixture, 'registry', { enumerable: false })
  return fixture
}

async function corrupt(
  storage: RegistryStorageFixture,
  namespace: string,
  key: { groupID: string; incarnation: number | null },
) {
  await storage.mutateStoredRecord(
    namespace,
    physicalRecordKey({ ...key, namespace, recordID: 'current' }),
    (bytes) => {
      bytes[bytes.length - 1] = (bytes[bytes.length - 1] ?? 0) ^ 1
      return bytes
    },
  )
}

export async function restoreHost(
  fixture: RegistryFixtureBase,
  bytes: Uint8Array,
): Promise<GroupHandle> {
  let host: Pick<ReadableGroupState, 'state' | 'credential' | 'ledger'>
  let state: NonNullable<ReturnType<typeof decodeClientState>>
  try {
    host = decodeStoredValue(bytes) as typeof host
    if (
      !(host?.state instanceof Uint8Array) ||
      typeof host.credential?.id !== 'string' ||
      typeof host.credential?.groupID !== 'string' ||
      !Array.isArray(host.ledger) ||
      !host.ledger.every((entry) => typeof entry === 'string')
    )
      throw new InvalidCandidateError('Invalid candidate envelope fields')
    const decoded = decodeClientState(host.state)
    if (decoded === undefined) throw new InvalidCandidateError('Missing host state')
    state = decoded
  } catch (cause) {
    throw new InvalidCandidateError('Invalid candidate envelope', { cause })
  }
  return registryFixtureRestore(fixture)({
    ...host,
    state: host.state,
    groupID: host.credential.groupID,
    incarnation: 1,
    version: 1,
    deleted: false,
    terminal: false,
    epoch: Number(state.groupContext.epoch),
    epochAuthenticator: state.keySchedule.epochAuthenticator,
    senderHWM: 0,
  })
}

async function acceptedOrdinary(
  fixture: RegistryFixtureBase,
  access: RegistryHandleAccess,
  options = { accepted: true },
) {
  const commands = controlCommands(access)
  if (commands === undefined) throw new Error('Missing managed commands')
  const op = {
    id: crypto.randomUUID(),
    kind: 'rotation' as const,
    revokes: false,
    body: new Uint8Array(),
    seq: 1,
    enqueuedAt: Date.now(),
    deadline: Date.now() + 30_000,
    stage: 'intent' as const,
  }
  const control = fixture.device.groups.ports(access.key).control
  await control.apply({ putOperations: [op] }, crypto.randomUUID())
  const built = await commands.execute('control.build', { op, input: { kind: 'rotation' } })
  const framed = {
    payload: built.entries.sealed,
    publishID: crypto.randomUUID(),
    expectedHead: null,
  }
  const result = await commands.execute('control.save', { id: built.id, frame: framed })
  if (result.kind !== 'saved') throw new Error('Missing saved candidate')
  const saved = (await control.load()).commitOnce
  if (saved === null) throw new Error('Missing saved journal')
  const journal = saved.journal
  const candidateHandle = await restoreHost(fixture, decodeControlJournal(journal).candidate)
  const candidate = { id: built.id }
  const alternate = { id: crypto.randomUUID() }

  const slot: ControlSlot = { ...saved }

  await fixture.installRows({
    key: access.key,
    control: {
      commitOnce: slot,
    },
  })
  const proof = {
    source: (await access.read()).source,
    coverage: 'complete' as const,
    position: asLogPosition('00001'),
    payloadDigest: slot.payloadDigest,
  }
  if (options.accepted)
    await fixture.installRows({
      key: access.key,
      control: { commitOnce: { ...slot, acceptedAs: proof.position } },
    })
  const expected = (await access.read()).source
  const write: AdoptionWrite = {
    mutationID: crypto.randomUUID(),
    expected: { ...expected, occurrence: proof, journal },
    anchorLanded: slot.digest,
    changes: {
      commitOnce: null,
      putOutcomes: [
        {
          id: crypto.randomUUID(),
          opID: slot.opID,
          at: 100,
          kind: 'landed',
          position: proof.position,
        },
      ],
      putApplied: [
        {
          epoch: slot.epoch,
          digest: slot.digest,
          payloadDigest: slot.payloadDigest,
          sequenceID: proof.position,
          opID: slot.opID,
          removed: false,
        },
      ],
      cursor: { position: proof.position, epoch: Number(candidateHandle.epoch) },
    },
  }
  return { candidate, alternate, write, expected, handle: candidateHandle }
}

export async function createForkNoticeFixture(params: {
  mode: 'real-mls' | 'double'
  ownershipContext?: OwnershipContextPort
  backgroundMaintenance?: 'gated'
  deferSplit?: boolean
}): Promise<
  ForkNoticeFixture<LogPosition> & {
    installSplit(): Promise<void>
    journalOwnMessage(id: string): Promise<{ id: string; epoch: number; authHash: string }>
  }
> {
  const real = await createRealGroup(1, `fork-notice-${crypto.randomUUID()}`)
  const member = real.members[0]
  if (member === undefined) throw new Error('Missing fork member')
  let signingReads = 0
  const identity = {
    ...real.committer.identity,
    get privateKey() {
      signingReads++
      return real.committer.identity.privateKey
    },
  }
  let fixture = await createRegistryFixture({
    groupID: member.handle.groupID,
    mode: params.mode,
    setup: 'empty',
    identity,
    ownershipContext: params.ownershipContext,
    options: { resolveLedgerEntries: real.resolveLedgerEntries },
  })
  const wrap = async (handle: GroupHandle) =>
    registryHandle({
      mode: params.mode,
      handle: await restoreGroup({
        state: handle.state,
        credential: handle.credential,
        ledgerEntries: handle.ledgerTokens,
        options: fixture.environment.options,
      }),
      options: fixture.environment.options,
    })
  const key = await fixture.registry.seed(await wrap(real.committer.handle), {
    packageUse: await fixture.packageUse(),
  })
  let local = (await commitKeyRotation(real.committer.handle)).newGroup
  const remote = (await commitKeyRotation(member.handle)).newGroup
  async function install() {
    const before = await fixture.device.groups.loadState(key)
    if (before === null || before.deleted) throw new Error('Missing fork installation')
    const handle = await wrap(local)
    if (params.mode === 'real-mls')
      await (await fixture.restoreHostSender(key.groupID)).carryReceiveProgress(handle)
    await fixture.installRows({
      key,
      state: {
        ...before,
        version: before.version + 1,
        epoch: Number(handle.epoch),
        state: encodeClientState(handle.state),
        epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
        ledger: handle.ledgerTokens,
      },
      trust: await recoveryTrustFor(
        handle,
        key,
        await fixture.device.groups.loadTrust(key.groupID),
      ),
    })
  }
  if (!params.deferSplit) await install()
  const emitted: ForkNoticeFixture['emitted'] = []
  let serviceKey = key
  const create = () =>
    createCheckpointService({
      registry: fixture.registry,
      key: serviceKey,
      identity: fixture.identity,
      onForkNotice: (event) => emitted.push(event),
    })
  let service = create()
  const factBytes = await service.checkpointFact(
    key,
    Number(local.epoch) - (params.deferSplit ? 1 : 0),
  )
  if (factBytes === null) throw new Error('Missing split fact')
  const fact = decodeEpochRosterFact(factBytes)
  const predecessorBytes = await service.checkpointFact(key, Number(remote.epoch) - 1)
  if (predecessorBytes === null) throw new Error('Missing common predecessor fact')
  const predecessor = decodeEpochRosterFact(predecessorBytes)
  const agreeingBody = {
    v: 1 as const,
    type: 'kumiai/checkpoint/v1' as const,
    groupID: key.groupID,
    genesisHash: predecessor.genesisHash,
    ciphersuite: predecessor.ciphersuite,
    epoch: predecessor.epoch,
    authHash: predecessor.authHash,
    parentAuthHash: predecessor.parentAuthHash,
    keyHash: checkpointKeyHash(member.identity.publicKey),
    leafIndex: member.handle.state.privatePath.leafIndex,
  }
  const agreeingPredecessorFrame = encodeEpochCheckpoint(
    agreeingBody,
    ed25519.sign(checkpointSignatureInput(agreeingBody), member.identity.privateKey),
  )
  const remoteHash = checkpointAuthHash({
    groupID: key.groupID,
    genesisHash: fact.genesisHash,
    epoch: Number(remote.epoch),
    epochAuthenticator: remote.state.keySchedule.epochAuthenticator,
  })
  function sign(identity: OwnIdentity) {
    const body = {
      v: 1 as const,
      type: 'kumiai/checkpoint/v1' as const,
      groupID: key.groupID,
      genesisHash: fact.genesisHash,
      ciphersuite: fact.ciphersuite,
      epoch: Number(remote.epoch),
      authHash: remoteHash,
      parentAuthHash: params.deferSplit ? fact.authHash : fact.parentAuthHash,
      keyHash: checkpointKeyHash(identity.publicKey),
      leafIndex: remote.state.privatePath.leafIndex,
    }
    return encodeEpochCheckpoint(
      body,
      ed25519.sign(checkpointSignatureInput(body), identity.privateKey),
    )
  }
  return {
    key,
    service: () => service,
    signingReads: () => signingReads,
    installSplit: install,
    async journalOwnMessage(id) {
      const epoch = Number(local.epoch)
      const canonical = await service.checkpointFact(serviceKey, epoch)
      if (canonical === null) throw new Error('Missing prospective installation')
      const fact = decodeEpochRosterFact(canonical)
      await fixture.device.groups.ports(serviceKey).outbox.put({
        seq: 1,
        protocol: 'chat',
        prc: 'posted',
        data: new Uint8Array([1]),
        status: 'accepted',
        lastAttempt: {
          incarnation: serviceKey.incarnation,
          epoch,
          publishID: id,
          attempts: 1,
          floor: null,
          segment: epoch,
          topicID: 'own-message-topic',
        },
      })
      return { id, epoch, authHash: fact.authHash }
    },
    holdProof: () => fixture.armNextWorkFault('pending'),
    async raw() {
      const rows = await fixture.inspectRows()
      return [...(rows.checkpoints ?? new Map<string, unknown>())].map(([id, bytes]) => {
        const address = JSON.parse(id)
        if (!(bytes instanceof Uint8Array)) throw new Error('Unsealed checkpoint')
        return { namespace: 'checkpoints', incarnation: address[1], bytes }
      })
    },
    frame: sign(member.identity),
    agreeingPredecessorFrame,
    nextSignerFrame: sign(real.committer.identity),
    async mergeFrames() {
      let branch = remote
      let parentAuthHash = remoteHash
      const frames = new Map<number, Uint8Array>()
      let update: Uint8Array | undefined
      while (Number(local.epoch) < 6) {
        local = (await commitKeyRotation(local)).newGroup
        await install()
        branch = (await commitKeyRotation(branch)).newGroup
        const epoch = Number(branch.epoch)
        const authHash = checkpointAuthHash({
          groupID: key.groupID,
          genesisHash: fact.genesisHash,
          epoch,
          epochAuthenticator: branch.state.keySchedule.epochAuthenticator,
        })
        const body = {
          v: 1 as const,
          type: 'kumiai/checkpoint/v1' as const,
          groupID: key.groupID,
          genesisHash: fact.genesisHash,
          ciphersuite: fact.ciphersuite,
          epoch,
          authHash,
          parentAuthHash,
          keyHash: checkpointKeyHash(member.identity.publicKey),
          leafIndex: branch.state.privatePath.leafIndex,
        }
        frames.set(
          epoch,
          encodeEpochCheckpoint(
            body,
            ed25519.sign(checkpointSignatureInput(body), member.identity.privateKey),
          ),
        )
        if (epoch === 6) {
          const updated = { ...body, keyHash: checkpointKeyHash(real.committer.identity.publicKey) }
          update = encodeEpochCheckpoint(
            updated,
            ed25519.sign(checkpointSignatureInput(updated), real.committer.identity.privateKey),
          )
        }
        parentAuthHash = authHash
      }
      const later = frames.get(6)
      const earlier = frames.get(4)
      const link = frames.get(5)
      if (
        later === undefined ||
        earlier === undefined ||
        link === undefined ||
        update === undefined
      )
        throw new Error('Missing fork lineage')
      return { later, earlier, link, update }
    },
    emitted,
    async snapshot() {
      return {
        state: await fixture.device.groups.loadState(key),
        trust: await fixture.device.groups.loadTrust(key.groupID),
        control: await fixture.device.groups.ports(key).control.load(),
        anchor: await fixture.device.groups.ports(key).anchor.load(),
        events: await fixture.safety().events(key),
      }
    },
    installedRecords: () => service.readRecords(),
    async restart() {
      fixture = await fixture.reopen()
      service = create()
    },
    async advance(count) {
      for (let i = 0; i < count; i++) {
        local = (await commitKeyRotation(local)).newGroup
        await install()
      }
    },
    async retire() {
      const recovery = await fixture.confirmedRecovery(key, { confirm: true })
      if (!('format' in recovery.record) || recovery.record.switchMutationID === null)
        throw new Error('Missing captured switch')
      serviceKey = await switchRecovery(fixture.registry, recovery.candidate, {
        source: recovery.source,
        rejoinID: recovery.record.id,
        proof: recovery.proof,
        write: {
          mutationID: recovery.record.switchMutationID,
          source: { rejoinID: recovery.record.id },
          destination: {
            control: {
              cursor: {
                position: recovery.proof.position,
                epoch: Number(recovery.candidate.epoch),
              },
            },
          },
        },
      })
      service = create()
    },
    close: () => fixture.close(),
  }
}

export async function createNotMemberFixture(
  params: {
    additionalResponder?: boolean
    sameDIDResponder?: boolean
    localEpoch?: number
    remoteEpoch?: number
    splitEpoch?: number
    mode?: 'real-mls' | 'double'
    options?: GroupOptions
    ownershipContext?: OwnershipContextPort
    backgroundMaintenance?: 'gated'
  } = {},
) {
  const { createCapturedFormerMember } = await import('./captured-recovery.js')
  const { createRegistryGroupMLS } = await import('../../src/registry-group-mls.js')
  const { createNotMemberHandler } = await import('../../src/safety-conditions.js')
  const multiKey = params.sameDIDResponder
    ? await createIdentity({
        keys: [
          { purpose: 'sig', alg: 'EdDSA' },
          { purpose: 'sig', alg: 'EdDSA' },
        ],
      })
    : undefined
  const base = await createCapturedFormerMember(true, multiKey)
  const alternateKey = multiKey?.keys[1]
  const alternate: OwnIdentity | undefined =
    multiKey === undefined || alternateKey === undefined
      ? undefined
      : {
          ...multiKey,
          publicKey: alternateKey.publicKey,
          privateKey: alternateKey.privateKey,
          signToken: ({ payload, ...options }) =>
            multiKey.signToken({
              payload,
              ...options,
              kid: alternateKey.fragment,
              embedLongForm: true,
            }),
        }
  const splitEpoch = params.splitEpoch ?? 10
  const localEpoch = params.localEpoch ?? 20
  const remoteEpoch = params.remoteEpoch ?? 12
  const clone = async (handle: GroupHandle) => {
    const state = decodeClientState(encodeClientState(handle.state))
    if (state === undefined) throw new Error('Missing diagnostic state')
    return restoreGroup({
      state,
      credential: handle.credential,
      ledgerEntries: handle.ledgerTokens,
      options: registryOptions({}),
    })
  }
  let common = await clone(base.earlierGroup)
  let own = await clone(base.requester.handle)
  const additionals: Array<{
    identity: OwnIdentity
    handle: GroupHandle
    fixture: RegistryFixture | null
  }> = []
  for (const identity of params.additionalResponder ? [randomIdentity()] : []) {
    const { createInvite, commitInvite, createKeyPackageBundle, processWelcome } = await import(
      '@kumiai/mls'
    )
    const lifecycle = (await import(
      new URL('../../../mls/test/fixtures/lifecycle-ledger.ts', import.meta.url).href
    )) as {
      bindingFor(
        identity: OwnIdentity,
        prefix?: ControllerBinding['prefix'],
        issuer?: { identity: OwnIdentity; parent: string },
      ): Promise<ControllerBinding>
      trustedGrant(identity: OwnIdentity): Promise<string>
    }
    const controller = await lifecycle.bindingFor(
      identity,
      undefined,
      identity.id === base.responder.identity.id
        ? undefined
        : {
            identity: base.responder.identity,
            parent: await lifecycle.trustedGrant(base.responder.identity),
          },
    )
    const bundle = await createKeyPackageBundle({ identity, controller })
    const { invite } = await createInvite({
      group: common,
      identity: base.responder.identity,
      recipientDID: identity.id,
    })
    const added = await commitInvite({ group: common, keyPackage: bundle.publicPackage, invite })
    common = added.newGroup
    await own.processMessage({ message: added.commitMessage })
    for (const previous of additionals)
      await previous.handle.processMessage({ message: added.commitMessage })
    additionals.push({
      identity,
      fixture: null,
      handle: (
        await processWelcome({
          identity,
          invite,
          welcome: added.welcomeMessage,
          keyPackageBundle: bundle,
          options: registryOptions({}),
        })
      ).group,
    })
  }
  while (Number(common.epoch) < splitEpoch - 1) {
    const rotation = await commitKeyRotation(common)
    common = rotation.newGroup
    await own.processMessage({ message: rotation.commitMessage })
    for (const additional of additionals)
      await additional.handle.processMessage({ message: rotation.commitMessage })
  }
  const local = await createRegistryFixture({
    mode: params.mode ?? 'real-mls',
    setup: 'empty',
    groupID: own.groupID,
    identity: base.requester.identity,
    ownershipContext: params.ownershipContext,
    options: params.options,
  })
  const remote = await createRegistryFixture({
    mode: 'real-mls',
    setup: 'empty',
    groupID: own.groupID,
    identity: base.responder.identity,
    ownershipContext: params.ownershipContext,
    options: params.options,
  })
  const localKey = await local.registry.seed(
    await registryHandle({
      mode: params.mode ?? 'real-mls',
      handle: await clone(own),
      options: local.environment.options,
    }),
    { packageUse: await local.packageUse() },
  )
  const remoteKey = await remote.registry.seed(await clone(common), {
    packageUse: await remote.packageUse(),
  })
  async function install(fixture: RegistryFixture, key: GroupKey, proposed: GroupHandle) {
    const handle =
      fixture === local
        ? await registryHandle({
            mode: params.mode ?? 'real-mls',
            handle: await clone(proposed),
            options: fixture.environment.options,
          })
        : proposed
    const previous = await fixture.device.groups.loadState(key)
    if (previous === null || previous.deleted) throw new Error('Missing diagnostic installation')
    if (fixture !== local || params.mode !== 'double')
      await (await fixture.restoreHostSender(key.groupID)).carryReceiveProgress(handle)
    await fixture.installRows({
      key,
      state: {
        ...previous,
        version: previous.version + 1,
        state: encodeClientState(handle.state),
        credential: handle.credential,
        ledger: handle.ledgerTokens,
        epoch: Number(handle.epoch),
        epochAuthenticator: handle.state.keySchedule.epochAuthenticator.slice(),
      },
      trust: await recoveryTrustFor(
        handle,
        key,
        await fixture.device.groups.loadTrust(key.groupID),
      ),
    })
  }
  for (const additional of additionals) {
    additional.fixture = await createRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: own.groupID,
      identity: additional.identity,
    })
    await additional.fixture.registry.seed(await clone(additional.handle), {
      packageUse: await additional.fixture.packageUse(),
    })
  }
  const continuing = await clone(common)
  const divergent = await clone(common)
  const continuers: Array<RegistryFixture> = []
  const { proposeSelfRemoval, commitSelfRemovals } = await import('@kumiai/mls')
  const removal = await proposeSelfRemoval(await clone(own))
  await common.processMessage({ message: removal.frame })
  for (const additional of additionals)
    await additional.handle.processMessage({ message: removal.frame })
  const removed = await commitSelfRemovals(common)
  if (removed === null) throw new Error('Missing excluding branch')
  let excluding = removed.newGroup
  await install(remote, remoteKey, excluding)
  for (const additional of additionals) {
    if (additional.fixture === null) throw new Error('Missing additional responder fixture')
    await additional.handle.processMessage({ message: removed.commitMessage })
    await install(additional.fixture, remoteKey, additional.handle)
  }
  while (Number(excluding.epoch) < remoteEpoch) {
    const rotation = await commitKeyRotation(excluding)
    excluding = rotation.newGroup
    await install(remote, remoteKey, excluding)
    for (const additional of additionals) {
      if (additional.fixture === null) throw new Error('Missing additional responder fixture')
      await additional.handle.processMessage({ message: rotation.commitMessage })
      await install(additional.fixture, remoteKey, additional.handle)
    }
  }
  if (alternate !== undefined) {
    const { createInvite, commitInvite, createKeyPackageBundle, processWelcome } = await import(
      '@kumiai/mls'
    )
    const { bindingFor, trustedGrant } = (await import(
      new URL('../../../mls/test/fixtures/lifecycle-ledger.ts', import.meta.url).href
    )) as {
      bindingFor(
        identity: OwnIdentity,
        prefix?: ControllerBinding['prefix'],
        issuer?: { identity: OwnIdentity; parent: string },
      ): Promise<ControllerBinding>
      trustedGrant(identity: OwnIdentity): Promise<string>
    }
    const creatorBinding1 = await bindingFor(alternate)
    const fork = (
      await createGroup({
        identity: alternate,
        groupID: own.groupID,
        controllerLog: { chain: creatorBinding1.prefix, events: [] },
        controller: creatorBinding1,
      })
    ).group
    const bundle = await createKeyPackageBundle({
      identity: base.requester.identity,
      controller: await bindingFor(base.requester.identity, undefined, {
        identity: alternate,
        parent: await trustedGrant(alternate),
      }),
    })
    const { invite } = await createInvite({
      group: fork,
      identity: alternate,
      recipientDID: base.requester.identity.id,
    })
    const added = await commitInvite({ group: fork, keyPackage: bundle.publicPackage, invite })
    const requester = (
      await processWelcome({
        identity: base.requester.identity,
        invite,
        welcome: added.welcomeMessage,
        keyPackageBundle: bundle,
        options: registryOptions({}),
      })
    ).group
    let handle = added.newGroup
    const fixture = await createRegistryFixture({
      mode: 'real-mls',
      setup: 'empty',
      groupID: own.groupID,
      identity: alternate,
    })
    const key = await fixture.registry.seed(await clone(handle), {
      packageUse: await fixture.packageUse(),
    })
    const additional = { identity: alternate, handle, fixture }
    additionals.unshift(additional)
    while (Number(handle.epoch) < splitEpoch - 1) {
      const rotation = await commitKeyRotation(handle)
      handle = rotation.newGroup
      await requester.processMessage({ message: rotation.commitMessage })
      await install(fixture, key, handle)
    }
    const removal = await proposeSelfRemoval(requester)
    await handle.processMessage({ message: removal.frame })
    const removed = await commitSelfRemovals(handle)
    if (removed === null) throw new Error('Missing alternate-key responder exclusion')
    handle = removed.newGroup
    await install(fixture, key, handle)
    while (Number(handle.epoch) < remoteEpoch) {
      handle = (await commitKeyRotation(handle)).newGroup
      await install(fixture, key, handle)
    }
    additional.handle = handle
  }
  while (Number(own.epoch) < localEpoch) {
    const rotation = await commitKeyRotation(own)
    own = rotation.newGroup
    await continuing.processMessage({ message: rotation.commitMessage })
    await install(local, localKey, own)
  }
  let localFixture = local
  let localMLS = await createRegistryGroupMLS({
    registry: localFixture.registry,
    key: localKey,
    identity: base.requester.identity,
    entrySlot: createLedgerEntrySlot(),
    recovery: localFixture.environment,
    target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
  })
  const remoteMLS = await createRegistryGroupMLS({
    registry: remote.registry,
    key: remoteKey,
    identity: base.responder.identity,
    entrySlot: createLedgerEntrySlot(),
    recovery: remote.environment,
    target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
  })
  const remoteService = createCheckpointService({
    registry: remote.registry,
    key: remoteKey,
    identity: base.responder.identity,
  })
  for (const row of await remoteService.readRecords())
    if (row.kind === 'fact') await remoteService.signInstalled(row.id)
  let current = true
  const handler = () =>
    createNotMemberHandler({
      registry: localFixture.registry,
      key: localKey,
      recovery: localFixture.environment,
      current: () => current,
    })
  return {
    key: localKey,
    remoteKey,
    local: () => localFixture,
    remote,
    mls: () => localMLS,
    remoteMLS,
    responderDID: base.responder.identity.id,
    service: () =>
      createCheckpointService({
        registry: localFixture.registry,
        key: localKey,
        identity: base.requester.identity,
      }),
    async proof(requestID = crypto.randomUUID()) {
      const request = await localMLS.createRecoveryRequest({
        requestID,
        deadlineMs: undefined,
        comparisonEpoch: splitEpoch,
      })
      const evidence = await remoteMLS.capturedRecovery?.sealRosterAbsence?.(request.request, null)
      if (evidence == null) throw new Error('Missing signed absence proof')
      return { ...request, evidence, requestID }
    },
    async secondProof(index = additionals.length - 1) {
      const additional = additionals[index]
      if (additional?.fixture == null) throw new Error('Missing second responder')
      const service = createCheckpointService({
        registry: additional.fixture.registry,
        key: remoteKey,
        identity: additional.identity,
      })
      for (const row of await service.readRecords())
        if (row.kind === 'fact') await service.signInstalled(row.id)
      const responder = await createRegistryGroupMLS({
        registry: additional.fixture.registry,
        key: remoteKey,
        identity: additional.identity,
        entrySlot: createLedgerEntrySlot(),
        recovery: additional.fixture.environment,
        target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
      })
      const requestID = crypto.randomUUID()
      const held = await localMLS.createRecoveryRequest({
        requestID,
        deadlineMs: undefined,
        comparisonEpoch: splitEpoch,
      })
      const evidence = await responder.capturedRecovery?.sealRosterAbsence?.(held.request, null)
      if (evidence == null) throw new Error('Missing second signed absence')
      return { ...held, evidence, requestID, responderDID: additional.identity.id }
    },
    async advanceResponder() {
      excluding = (await commitKeyRotation(excluding)).newGroup
      await install(remote, remoteKey, excluding)
      for (const row of await remoteService.readRecords())
        if (row.kind === 'fact') await remoteService.signInstalled(row.id)
    },
    diagnose: (input: { evidence: Uint8Array; requestID: string; requestKey: Uint8Array }) =>
      handler()(input),
    stop: () => {
      current = false
    },
    async advance() {
      own = (await commitKeyRotation(own)).newGroup
      await install(localFixture, localKey, own)
    },
    async confirmedRecovery() {
      const recovery = await createRegistryRecovery({
        format: 'captured',
        mode: 'real-mls',
        identity: localFixture.identity,
        options: localFixture.environment.options,
        source: await clone(own),
        sourceKey: localKey,
        recoverySource: await registryFixtureRecoverySource(localFixture, localKey),
        responder: { identity: remote.identity, group: await clone(continuing) },
      })
      await registerFixtureRequest(localFixture, recovery.record)
      retainCapturedDestination(localFixture, recovery)
      await localFixture.installRows({ key: localKey, control: { putRejoin: recovery.record } })
      return { ...recovery, source: await registryFixtureRecoverySource(localFixture, localKey) }
    },
    async continuing(options: { divergent?: boolean; epoch?: number } = {}) {
      let offered = await clone(options.divergent ? divergent : continuing)
      while (Number(offered.epoch) < (options.epoch ?? localEpoch))
        offered = (await commitKeyRotation(offered)).newGroup
      const survivor = await createRegistryFixture({
        mode: 'real-mls',
        setup: 'empty',
        groupID: own.groupID,
        identity: base.responder.identity,
      })
      continuers.push(survivor)
      await survivor.registry.seed(offered, {
        packageUse: await survivor.packageUse(),
      })
      return survivor
    },
    async restart() {
      localFixture = await localFixture.reopen()
      localMLS = await createRegistryGroupMLS({
        registry: localFixture.registry,
        key: localKey,
        identity: base.requester.identity,
        entrySlot: createLedgerEntrySlot(),
        recovery: localFixture.environment,
        target: { targetID: 'diagnostic-hub', topicID: 'diagnostic-commits' },
      })
    },
    async close() {
      await localFixture.close()
      await remote.close()
      for (const additional of additionals) await additional.fixture?.close()
      for (const survivor of continuers) await survivor.close()
    },
  }
}
