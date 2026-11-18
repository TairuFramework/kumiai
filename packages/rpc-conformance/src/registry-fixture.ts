import type {
  ConformanceAdmissionContext,
  ConformanceEvictionPrerequisiteResult,
} from './group-mls.js'
import type { ConformanceSourceWireGate } from './source-wire.js'

type PublicOutcome<T> = T extends { kind: 'unknown' } ? Omit<T, 'lostCommit'> : T
type PublicRejoin<T> = T extends { source: infer TSource }
  ? Omit<T, 'candidate' | 'requestKey' | 'source'> & { source: Omit<TSource, 'trust'> }
  : never
export type ConformancePublicControlSnapshot = Omit<
  ConformanceControlSnapshot,
  'commitOnce' | 'outcomes' | 'rejoin'
> & {
  commitOnce: Omit<NonNullable<ConformanceControlSnapshot['commitOnce']>, 'journal'> | null
  outcomes: Array<PublicOutcome<ConformanceControlSnapshot['outcomes'][number]>>
  rejoin: PublicRejoin<NonNullable<ConformanceControlSnapshot['rejoin']>> | null
}

import type { ConformanceAnchorSlot } from './anchor-store.js'
import type {
  ConformanceAdoptionExpected,
  ConformanceAdoptionWrite,
  ConformanceCapturedRejoinRecord,
  ConformanceControlChanges,
  ConformanceControlSnapshot,
  ConformanceGroupCondition,
  ConformanceNotMemberEvidence,
  ConformanceRecoverySource,
  ConformanceResyncProof,
  ConformanceStoredRejoinRecord,
  ConformanceWelcomeObligation,
} from './control-store.js'
import type { ConformanceRosterEntry, ConformanceSendAdmission } from './group-mls.js'
import type {
  ConformanceManualRecoveryRecord,
  ConformanceManualRecoveryStore,
} from './manual-recovery.js'
import type {
  ConformanceAppSettlementObligation,
  ConformanceBoundaryPause,
  ConformanceDevicePackageAdapters,
  ConformanceDevicePersistence,
  ConformanceEpochIdentity,
  ConformanceGroupKey,
  ConformanceGroupRecoveryTrust,
  ConformanceGroupStateRecord,
  ConformanceGroupStores,
  ConformanceGroupTransaction,
  ConformanceOpenAppInput,
  ConformanceOpenAppResult,
  ConformancePackageUse,
  ConformancePendingAppFrames,
  ConformancePersistenceEvent,
  ConformanceSourceBoundary,
  ConformanceStorageAppOutboxEntry,
} from './persistence-fixture.js'
import type { ConformanceGroupSafety } from './safety.js'

export type ConformanceRecoveryPendingReason =
  | 'no-reply'
  | 'no-eligible-responder'
  | 'target-behind'
  | 'target-unresolved'
export type ConformanceRegistryPeerStatus =
  | {
      kind: 'pending-app-drain'
      reason?: 'source-unreadable' | 'fence-retry'
      key: ConformanceGroupKey
      transition: string
      path: 'received' | 'own' | 'replacement'
      fromEpoch: number
      toEpoch: number
      evicted: Array<number>
      topics: Array<{
        protocol: string
        topicID: string
        segmentAnchorEpoch: number | null
        after: string | null
        targetHead: string | null
        reason:
          | 'fetching'
          | 'fetch-failed'
          | 'fetch-stalled'
          | 'fetch-capacity'
          | 'opening'
          | 'storage-failed'
          | 'source-unreadable'
          | 'held'
          | 'prefix-unknown'
          | 'fence-retry'
          | 'observation-lost'
      }>
      attempts: number
      nextRetryAt: number | null
      lastError?: unknown
    }
  | { kind: 'source-revoked'; error: Error }
  | { kind: 'receive-ended'; error?: unknown }
  | { kind: 'starting' | 'running' | 'switching' | 'disposed' }
  | {
      kind: 'switch-blocked'
      key: ConformanceGroupKey
      reason: 'opened-records' | 'publication-settlement'
      pending: number
    }
  | { kind: 'pending'; reason?: ConformanceRecoveryPendingReason; authorisationID?: string }
  | { kind: 'spent-set-corrupt'; eventID: string }
  | {
      kind: 'not-member'
      eventID: string
      evidence: ConformanceNotMemberEvidence
      retrying: true
      pendingReason?: ConformanceRecoveryPendingReason
      authorisationID?: string
    }
  | { kind: 'failed'; error: unknown }

export type ConformanceRegistryHandle = {
  groupID: string
  epoch: bigint
  credential: { id: string; groupID: string }
  ledgerTokens: Array<string>
  listMembers(): Array<{ id: string; leafIndex: number }>
  sendAdmission(): { epoch: number; admissible: boolean }
}
export type ConformanceRegistryRuntime = {
  snapshot():
    | (ConformanceEpochIdentity & {
        condition?: ConformanceGroupCondition | null
        stateVersion: number
        members: ReadonlySet<string>
        available: boolean
      })
    | null
  onEpochChanged(
    listener: (value: ReturnType<ConformanceRegistryRuntime['snapshot']>) => void,
  ): () => void
}
export type ConformanceRegistryControlSnapshot = ConformanceControlSnapshot
export type ConformanceRegistryControlRead<THandle> = {
  handle: THandle
  source: ConformanceAdoptionExpected
}
export type ConformanceRegistryAdoptionFactory = (staged: {
  incarnation: number
  epochAfter: number
  removed: boolean
  epochAuthenticator: Uint8Array
}) => ConformanceAdoptionWrite<string>
export type ConformancePersistContext<THandle> = THandle extends {
  bootstrapLedger(tokens: Array<string>, options?: infer TOptions): unknown
}
  ? NonNullable<TOptions> extends { persist?: infer TPersist }
    ? NonNullable<TPersist> extends (handle: THandle, ctx: infer TContext) => unknown
      ? TContext
      : never
    : never
  : never

export type ConformanceGroupReadSnapshot = {
  source: ConformanceAdoptionExpected
  epoch: number
  roster: Array<ConformanceRosterEntry>
  ledger: Array<string>
  ledgerComplete: boolean
}
export type ConformanceRegistryAccess<_THandle> = {
  key: ConformanceGroupKey
  runtime: ConformanceRegistryRuntime
  epoch(): number
  stateVersion(): number
  admission(): ConformanceSendAdmission
  read(): Promise<ConformanceGroupReadSnapshot>
  readControl(): Promise<{
    snapshot: ConformanceGroupReadSnapshot
    control: ConformancePublicControlSnapshot
  }>
  openBatch(frames: Array<ConformanceOpenAppInput>): Promise<Array<ConformanceOpenAppResult>>
  pending: ConformancePendingAppFrames
  adopt(
    next: ConformanceManagedRecoveryCandidate,
    expected: ConformanceAdoptionExpected,
    write: ConformanceAdoptionWrite<string>,
    admission?: ConformanceAdmissionContext,
  ): Promise<'installed' | 'noop' | 'moved' | ConformanceEvictionPrerequisiteResult>
  onRetire(hook: () => Promise<void>): () => void
}
export type ConformanceLegacyRegistryRecoverySource = ConformanceAdoptionExpected & {
  trust: ConformanceGroupRecoveryTrust
  lifetimeRevision: number
}
export type ConformanceLegacyResyncProof = {
  targetID: string
  topicID: string
  groupInfoEpoch: number
  captureHead: string | null
  position: string
  payloadDigest: string
  verdict: Uint8Array
}
export type ConformanceRegistrySwitchWrite = {
  mutationID: string
  source: { rejoinID: string; authorisationID?: string }
  destination: { control: { cursor: { position: string; epoch: number } } }
}
export type ConformanceManagedRecoveryCandidate = { id: string }
export type ConformanceRegistry<THandle> = {
  declareRestoredFromBackup(): Promise<void>
  sourceWire(key: ConformanceGroupKey): Promise<ConformanceSourceWireGate>
  start(): Promise<void>
  access(groupID: string): Promise<ConformanceRegistryAccess<THandle>>
  seed(
    group: THandle,
    params: { replace?: boolean; packageUse: ConformancePackageUse | null },
  ): Promise<ConformanceGroupKey>
  recoverySource(groupID: string): Promise<ConformanceRegistryRecoverySource>
  switchIncarnation(
    candidate: ConformanceManagedRecoveryCandidate,
    params: {
      source: ConformanceLegacyRegistryRecoverySource | ConformanceRegistryRecoverySource
      rejoinID: string
      proof: ConformanceLegacyResyncProof | ConformanceRegistryResyncProof
      write: ConformanceRegistrySwitchWrite
    },
  ): Promise<ConformanceGroupKey>
  delete(key: ConformanceGroupKey): Promise<void>
  dispose(): Promise<void>
}

type RegistryFixtureRows = {
  key: ConformanceGroupKey
  state?: ConformanceGroupStateRecord
  trust?: ConformanceGroupRecoveryTrust
  control?: ConformanceControlChanges<string>
  anchor?: ConformanceAnchorSlot | null
  outbox?: Array<ConformanceStorageAppOutboxEntry>
  events?: Array<ConformancePersistenceEvent>
  settlements?: Array<{ seq: number; value: ConformanceAppSettlementObligation }>
  manualRecoveries?: Array<ConformanceManualRecoveryRecord>
}
type RegistryFixturePendingFault = {
  rejected: Promise<void>
  finish(outcome: 'commit' | 'rollback'): Promise<void>
}
export type ConformanceSeedAdmissionRefusalReason =
  | 'package-consumed'
  | 'spent'
  | 'fork-halted'
  | 'replace-required'
  | 'invalid-active-metadata'
  | 'unavailable'
  | 'invalid-genesis'
  | 'invalid-package-use'
  | 'successor-tombstone'

export type ConformanceWelcomeCandidate =
  | 'exact'
  | 'alternate'
  | 'restored'
  | 'newer'
  | 'unusedOlder'
export type ConformanceWelcomeHistory<THandle> = Record<ConformanceWelcomeCandidate, THandle> & {
  packageUses: Record<ConformanceWelcomeCandidate, ConformancePackageUse>
}
export type ConformanceRegistryFixtureBase<
  THandle,
  TTx extends ConformanceGroupTransaction = ConformanceGroupTransaction,
> = {
  device: ConformanceDevicePersistence<TTx>
  packages: ConformanceDevicePackageAdapters
  packageUse(): Promise<ConformancePackageUse>
  identity: { id: string; privateKey: Uint8Array; publicKey: Uint8Array }
  environment: {
    identity: { id: string; privateKey: Uint8Array; publicKey: Uint8Array }
    options: object
  }
  makeHandle(epoch: number, groupID?: string): Promise<THandle>
  authenticator(handle: THandle): Promise<Uint8Array>
  stateBytes(handle: THandle): Uint8Array
  advanceSender(handle: THandle): Promise<void>
  advance(handle: THandle): Promise<THandle>
  welcomeHistory(kind: ConformancePackageUse['kind']): Promise<ConformanceWelcomeHistory<THandle>>
  confirmedRecovery(
    sourceKey: ConformanceGroupKey,
    options?: { confirm?: boolean; missingLedger?: boolean; format?: 'legacy' | 'captured' },
  ): Promise<{
    candidate: THandle
    record: ConformanceStoredRejoinRecord
    source: ConformanceLegacyRegistryRecoverySource | ConformanceRegistryRecoverySource
    proof: ConformanceLegacyResyncProof | ConformanceRegistryResyncProof
  }>
  acceptedOrdinary(
    access: ConformanceRegistryAccess<THandle>,
    options?: { accepted: boolean },
  ): Promise<{
    candidate: ConformanceManagedRecoveryCandidate
    alternate: ConformanceManagedRecoveryCandidate
    expected: ConformanceAdoptionExpected
    write: ConformanceAdoptionWrite<string>
  }>
  serveRetiredWelcomes(
    key: ConformanceGroupKey,
    deliver: (welcome: ConformanceWelcomeObligation) => Promise<void>,
  ): Promise<{ remaining: Array<string>; failures: Array<unknown> }>
  installRows(rows: RegistryFixtureRows): Promise<void>
  inspectRows(): Promise<Record<string, Map<string, unknown>>>
  corruptState(key: ConformanceGroupKey): Promise<void>
  removeStateBytes(key: ConformanceGroupKey): Promise<void>
  corruptTrust(groupID: string, damage?: 'unreadable' | 'empty-spent'): Promise<void>
  removeTrust(groupID: string): Promise<void>
  failTrustReads(error: Error | null): void
  mutateMetadata(key: ConformanceGroupKey, fn: (value: unknown) => unknown): Promise<void>
  holdColdPublication(groupID: string): { started: Promise<void>; release(): void }
  holdRestore(groupID: string): { started: Promise<void>; release(): void }
  holdProof(mutationID: string): { started: Promise<void>; release(): void }
  restores(): number
  restoreHostSender(groupID?: string): Promise<THandle>
  restoreCount(groupID: string): number
  coldLoadCount(groupID: string): number
  overrideRestore(
    fn: (
      record: ConformanceGroupStateRecord & { deleted: false; state: Uint8Array },
    ) => Promise<THandle>,
  ): void
  onPhase(
    phase: 'prepare' | 'work' | 'effects' | 'finalise' | 'account' | 'proof' | 'hook',
    fn: () => void | Promise<void>,
  ): void
  constructPrepareStores(): ConformanceGroupStores<TTx>
  reopen(): Promise<ConformanceRegistryFixtureBase<THandle, TTx>>
  close(): Promise<void>
  armNextWorkFault(point: 'pending'): RegistryFixturePendingFault & { mutationID: Promise<string> }
  armNextWorkFault(point: 'after-first-write' | 'before-commit' | 'commit-then-reject'): {
    mutationID: Promise<string>
  }
  armWorkFault(mutationID: string, point: 'pending'): RegistryFixturePendingFault
  armWorkFault(
    mutationID: string,
    point: 'after-first-write' | 'before-commit' | 'commit-then-reject',
  ): void
}
export type ConformanceRegistryFixture<
  THandle,
  TTx extends ConformanceGroupTransaction = ConformanceGroupTransaction,
> = Omit<ConformanceRegistryFixtureBase<THandle, TTx>, 'reopen'> & {
  onRetirePrepared(key: ConformanceGroupKey, hook: () => Promise<void>): () => void
  resolveRecoverySwitch(
    record: ConformanceCapturedRejoinRecord,
  ): Promise<
    { kind: 'committed'; destination: ConformanceGroupKey } | { kind: 'rolled-back' | 'pending' }
  >
  manageRecoveryCandidate(
    registry: ConformanceRegistry<THandle>,
    candidate: THandle,
    params: Parameters<ConformanceRegistry<THandle>['switchIncarnation']>[1],
  ): Promise<ConformanceManagedRecoveryCandidate>
  registry: ConformanceRegistry<THandle>
  manualRecovery(): ConformanceManualRecoveryStore
  safety(): ConformanceGroupSafety
  reopen(): Promise<ConformanceRegistryFixture<THandle, TTx>>
}

export type ConformanceRegistryRecoverySource =
  ConformanceRecoverySource<ConformanceGroupRecoveryTrust>
export type ConformanceRegistryResyncProof<Position extends string = string> =
  ConformanceResyncProof<Position>

export async function switchRecovery<THandle>(
  fixture: Pick<ConformanceRegistryFixture<THandle>, 'manageRecoveryCandidate'>,
  registry: ConformanceRegistry<THandle>,
  candidate: THandle,
  params: Parameters<ConformanceRegistry<THandle>['switchIncarnation']>[1],
): Promise<ConformanceGroupKey> {
  return registry.switchIncarnation(
    await fixture.manageRecoveryCandidate(registry, candidate, params),
    params,
  )
}

export type ConformanceRetainedKind =
  | 'access'
  | 'clone'
  | 'prepared'
  | 'wire'
  | 'callback'
  | 'exporter'
export type ConformanceSourceWitness = {
  pauseNext(boundary: ConformanceSourceBoundary): ConformanceBoundaryPause
  counts(): Record<ConformanceSourceBoundary, number>
  resetCounts(): void
  flushReady(): Promise<void>
  invoke(alias: string): Promise<void>
  retain(kind: ConformanceRetainedKind): Promise<{ invoke(): Promise<void> }>
  remove(): Promise<void>
  failStop(): Promise<void>
  switchIncarnation(): Promise<ConformanceGroupKey>
  readmitWelcome(): Promise<ConformanceGroupKey>
  damageState(): Promise<void>
  completeSavedPlaintext(): Promise<void>
}
export type ConformanceSourceAuthorityFixture<THandle> = Omit<
  ConformanceRegistryFixture<THandle>,
  'reopen'
> & {
  witness: ConformanceSourceWitness
  authority: {
    quiesce(transition: string): Promise<{ release(): void }>
    prepareAlias(alias: string): Promise<void>
    aliasResult(): unknown
    acknowledgementState(kind: 'checkpoint' | 'outbox'): Promise<unknown>
    expectedLedger(): Array<string>
    expectedEpoch(): number
    expectedCandidateEpoch(): number
    deviceRead(): Promise<unknown>
    failNext(boundary: ConformanceSourceBoundary, error: Error): void
    restartStartup(): Promise<ConformanceBoundaryPause>
    prepareWelcome(): Promise<void>
    probeDeviceRoot(): Promise<unknown>
    probeAfterAwaitDeviceRoot(): ConformanceBoundaryPause & { result: Promise<unknown> }
    pausePrivate(): ConformanceBoundaryPause & { kind: 'derivation' | 'settlement' }
    prepareSwitch(): Promise<void>
    switchWith(change: 'valid' | 'mutation' | 'version'): Promise<ConformanceGroupKey>
    cancel(): Promise<void>
    holdTransportSettlement(): ConformanceBoundaryPause
    enqueueUnpublished(): Promise<void>
    abandoned(): Promise<boolean>
    damageMetadata(damage: 'missing' | 'unreadable' | 'terminal'): Promise<void>
    declare(): Promise<void>
    groupID(): string
    restoreWork(): Promise<unknown>
    transactions(): number
    progress(): unknown
    lease(): unknown
    holdTerminalProof(): ConformanceBoundaryPause
    terminalCommitted(): Promise<boolean>
    rollbackNext(): ConformanceBoundaryPause
    fresh(): Promise<void>
    freshRecovery(): Promise<void>
    readResults(): Promise<{
      read: unknown
      control: unknown
      callbackCalls: number
      diagnostic: unknown
    }>
    exported(): Uint8Array
    pending(): Promise<number>
    completionEffect(): Promise<boolean>
    verifyPublic(): Promise<{ checkpoint: boolean }>
  }
  reopen(): Promise<ConformanceSourceAuthorityFixture<THandle>>
}

export type ConformanceWelcomeRestoreFixture<THandle> = Omit<
  ConformanceRegistryFixture<THandle>,
  'reopen'
> & {
  prepareWelcomePair(kind: ConformancePackageUse['kind']): Promise<{
    first: { handle: THandle; packageUse: ConformancePackageUse }
    second: { handle: THandle; packageUse: ConformancePackageUse }
  }>
  seedRestoreEntries(): Promise<
    Array<{
      key: ConformanceGroupKey
      entry: ConformanceStorageAppOutboxEntry
      certified: boolean
    }>
  >
  cleanupPass(): Promise<void>
  cleanupResults(results: Array<'removed' | 'expired' | 'retry' | 'unsupported'>): void
  networkCounts(): { publish: number; fetch: number; cleanup: number }
  startPeer(key: ConformanceGroupKey): Promise<{ kind: string }>
  reopen(): Promise<ConformanceWelcomeRestoreFixture<THandle>>
}
