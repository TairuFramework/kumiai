import type { LeafNodeExtension } from 'ts-mls'

import type { ConformanceAnchorSlot, ConformanceAnchorStore } from './anchor-store.js'
import type { ConformanceCheckpointRecord, ConformanceCheckpointStore } from './checkpoint.js'
import type {
  ConformanceAdoptionWrite,
  ConformanceControlChanges,
  ConformanceControlSnapshot,
  ConformanceControlStore,
  ConformanceForkHalt,
  ConformanceGroupCondition,
  ConformanceGroupConditionEvent,
  ConformanceGroupSafetyEvent,
  ConformanceRecoveryUnavailableEvent,
} from './control-store.js'
import type { ConformanceGroupCrypto, ConformanceUnwrapResult } from './group-crypto.js'
import type { ConformanceSendAdmission } from './group-mls.js'
import type {
  ConformanceAppDrainExemption,
  ConformanceAppDrainNotice,
  ConformancePendingDrain,
} from './pending-group-crypto.js'

export type ConformanceMemberCredential = { id: string; groupID: string }
export type ConformanceSignedEvent = {
  event: {
    v: 1
    t: 'icp' | 'rot'
    i?: string
    g: number
    s: number
    p?: string
    crit: boolean
  }
  sigs: Array<string>
  recoveryKey?: string
}
type ConformanceProofRef =
  | { chainIndex: number }
  | { snapshot: number }
  | { event: string; epoch?: string }
type ConformanceEpochCommon = {
  v: 1
  i: string
  g: number
  e: string
  p: Array<string>
  crit: boolean
  by?: string
}
type ConformanceEpochEvent = ConformanceEpochCommon &
  (
    | { t: 'add'; did: string; key: string; lease: number }
    | { t: 'ren'; add: string; lease: number }
    | { t: 'rmv'; add: string }
    | { t: 'rev'; x: string }
  )
export type ConformanceControllerBinding = {
  id: string
  prefix: Array<ConformanceSignedEvent>
  capability?: string
  holderGrant?: string
  member?: { add: string; g: number }
  iat?: number
}
export type ConformanceDeviceRegistry = {
  devices: ReadonlyMap<
    string,
    {
      controller: string
      status: 'active' | 'revoked'
      label?: string
      proofRef?: ConformanceProofRef
      reason?: 'reset'
      cascadedFrom?: string
    }
  >
  controllers: ReadonlyMap<
    string,
    {
      recordedLog?: {
        chain: Array<ConformanceSignedEvent>
        events: Array<{ event: ConformanceEpochEvent; sigs: Array<string>; recoveryKey?: string }>
      }
      genFloor: number
      timeFloor: number
      attestations: ReadonlyMap<string, number>
      removedMembers: ReadonlyMap<
        string,
        { did: string; gen: number; proofRef: ConformanceProofRef }
      >
      survivorGrants: ReadonlyMap<string, string>
      beacon?: { logLength: number; headDigest: string }
    }
  >
}
export type ConformanceLeafNode = {
  hpkePublicKey: Uint8Array
  signaturePublicKey: Uint8Array
  credential:
    | { credentialType: 1; identity: Uint8Array }
    | { credentialType: 2; certificates: Array<Uint8Array> }
    | { credentialType: number; data: Uint8Array }
  capabilities: {
    versions: Array<number>
    ciphersuites: Array<number>
    extensions: Array<number>
    proposals: Array<number>
    credentials: Array<number>
  }
  signature: Uint8Array
  extensions: Array<LeafNodeExtension>
} & (
  | { leafNodeSource: 1; lifetime: { notBefore: bigint; notAfter: bigint } }
  | { leafNodeSource: 2 }
  | { leafNodeSource: 3; parentHash: Uint8Array }
)
export type ConformancePublicTree = Array<
  | { nodeType: 1; leaf: ConformanceLeafNode }
  | {
      nodeType: 2
      parent: { hpkePublicKey: Uint8Array; parentHash: Uint8Array; unmergedLeaves: Array<number> }
    }
  | undefined
>
export type ConformanceAppCursorStoreSaveParams = { topicID: string; position: string }
export type ConformanceAppCursorStore = {
  load(topicID: string): Promise<string | null>
  save(params: ConformanceAppCursorStoreSaveParams): Promise<void>
}
export type ConformanceKeyPackageRecord = {
  kind: 'ordinary'
  ref: string
  keyPackage: string
  privatePackage: string
  notAfter: number
}
export type ConformanceLastResortRecord = Omit<ConformanceKeyPackageRecord, 'kind'> & {
  kind: 'last-resort'
  uploadedAt: number | null
}
export type ConformanceKeyPackagePoolStorePutParams = {
  ownerDID: string
  record: ConformanceKeyPackageRecord
}
export type ConformanceLastResortStorePutParams = {
  ownerDID: string
  record: ConformanceLastResortRecord
}
export type ConformancePackageStoreDeleteParams = { ownerDID: string; ref: string }
export type ConformanceKeyPackagePoolStore = {
  list(ownerDID: string): Promise<Array<ConformanceKeyPackageRecord>>
  put(params: ConformanceKeyPackagePoolStorePutParams): Promise<void>
  delete(params: ConformancePackageStoreDeleteParams): Promise<void>
  consume(ref: string, groupID: string): Promise<void>
  receipt(ref: string): Promise<{ groupID: string } | null>
}
export type ConformanceBundleSource<TBundle = unknown> = {
  sourceID: string
  kind: ConformancePackageUse['kind']
  bundles(): Promise<Array<TBundle>>
  consume(ref: string, groupID: string): Promise<void>
  receipt(ref: string): Promise<{ groupID: string } | null>
}

export type ConformanceDeviceCleanupResult = 'removed' | 'expired' | 'retry' | 'unsupported'
export type ConformanceDevicePackageAdapters<TBundle = unknown> = {
  providerID: string
  ownerDID: string
  sources: Array<ConformanceBundleSource<TBundle> & { providerID: string; ownerDID: string }>
  stores: Array<{
    sourceID: string
    kind: ConformancePackageUse['kind']
    providerID: string
    ownerDID: string
    store: ConformanceKeyPackagePoolStore | ConformanceLastResortStore
  }>
  rotateAvailability(): Promise<void>
  cleanup(row: ConformanceHubCleanupRow): Promise<ConformanceDeviceCleanupResult>
}

export type ConformanceLastResortStore = Omit<ConformanceKeyPackagePoolStore, 'list' | 'put'> & {
  list(ownerDID: string): Promise<Array<ConformanceLastResortRecord>>
  put(params: ConformanceLastResortStorePutParams): Promise<void>
}

export type ConformanceCheckpointFactRecord = {
  kind: 'fact'
  id: string
  key: ConformanceGroupKey
  epoch: number
  canonical: Uint8Array
  supersededAt: number | null
}

export type ConformanceCheckpointPreparation = {
  prepareInstallationCheckpoint(params: {
    key: ConformanceGroupKey
    trust: ConformanceGroupRecoveryTrust
    confirmedTranscriptHash: Uint8Array
    mutationID: string
    stateVersion: number
    previousFact: Uint8Array | null
  }): Promise<ConformanceCheckpointFactRecord>
  readConfirmedTranscriptHash(state: Uint8Array | null): Promise<Uint8Array>
}

export type ConformanceGroupKey = { groupID: string; incarnation: number }
export type ConformanceAppHoldRecord = {
  kind: 'app-hold'
  id: string
  key: ConformanceGroupKey
  producer: 'app-report'
  eventID: string
  reportMutationID: string
  clearedAt: number | null
}
export type ConformanceHoldHistoryRecord = {
  kind: 'hold-history'
  id: string
  key: ConformanceGroupKey
  halt: ConformanceForkHalt
  reportMutationID: string
}

export type ConformanceEpochIdentity = ConformanceGroupKey & {
  epoch: number
  authenticator: Uint8Array
}

export type ConformancePackageUse = {
  sourceID: string
  ref: string
  kind: 'ordinary' | 'last-resort'
}

export type ConformanceGroupLifetime = {
  groupID: string
  latestIncarnation: number
  activeIncarnation: number | null
  revision: number
  mutationID: string
  restorePending: boolean
}

export type ConformanceGroupStateRecord = ConformanceGroupKey & { version: number } & (
    | { deleted: true }
    | {
        deleted: false
        terminal: boolean
        epoch: number
        epochAuthenticator: Uint8Array
        state: Uint8Array | null
        credential: { id: string; groupID: string }
        ledger: Array<string>
        senderHWM: number
      }
  )

export type ConformanceGroupRecoveryTrust = {
  groupID: string
  genesisAnchor: Uint8Array
  installed: ConformanceEpochIdentity
  signerTree: ConformancePublicTree
  registry: ConformanceDeviceRegistry
  credential: ConformanceMemberCredential
  binding: ConformanceControllerBinding | null
  ledger: Array<string>
  ciphersuiteName: string
  spentEpochAuthenticators: Array<Uint8Array>
}

export type ConformanceSubmitContext = { startVersion(groupID: string): number }
export type ConformanceSubmitHook = {
  validate?: (context: ConformanceSubmitContext) => void
  close?: () => void
}

export type ConformanceGroupTransaction = {
  providerID: string
  groupID: string | null
  startWriteVersion(groupID: string): number
  isRoot(): boolean
  writeOutcome(
    groupID: string,
  ): { kind: 'pending' | 'ambiguous' | 'rolled-back' } | { kind: 'committed'; writeVersion: number }
  onWriteOutcome(listener: () => void): () => void
  onSubmit(hook: ConformanceSubmitHook): void
  onCommit(fn: () => void): void
  onRollback(fn: () => void): void
}

export type ConformanceIncarnationStores<Position extends string = string> = {
  state: {
    load(): Promise<ConformanceGroupStateRecord | null>
    loadInitialIdentity(): Promise<ConformanceEpochIdentity | null>
    loadMetadata(): Promise<ConformanceStateMetadata | null>
    save(
      record: ConformanceGroupStateRecord,
      expected?: ConformanceAdoptionWrite<Position>['expected'],
    ): Promise<void>
  }
  control: {
    load(): Promise<ConformanceControlSnapshot<Position>>
    apply(changes: ConformanceControlChanges<Position>, mutationID: string): Promise<void>
  }
  anchor: {
    load(): Promise<ConformanceAnchorSlot | null>
    save(slot: ConformanceAnchorSlot | null): Promise<void>
  }
  pending: Omit<ConformancePendingDrain, 'complete' | 'abandon'> & {
    recordGiveUp(notice: ConformanceAppDrainNotice): Promise<void>
    abandon(input: Parameters<ConformancePendingDrain['abandon']>[0]): Promise<boolean>
    done(frame: {
      id: string
      topicID: string
      position: string
    }): Promise<{ frameID: string; topicID: string; position: string } | null>
    adoptTransition(transition: string): Promise<void>
    list(): Promise<Array<ConformanceStoragePendingAppFrame>>
    put(records: Array<ConformanceStoragePendingAppFrame>): Promise<void>
    poison(records: Array<ConformanceAppPoisonRecord>): Promise<void>
    listPoison(): Promise<Array<ConformanceAppPoisonRecord>>
    complete(ids: Array<string>): Promise<void>
  }
  cursor: {
    load(topicID: string): Promise<string | null>
    save(topicID: string, position: string): Promise<void>
    clear(): Promise<void>
  }
  outbox: {
    list(): Promise<Array<ConformanceStorageAppOutboxEntry>>
    put(entries: Array<ConformanceStorageAppOutboxEntry>): Promise<void>
    remove(seqs: Array<number>): Promise<void>
    clear(): Promise<void>
  }
  meta: {
    loadSettlement(seq: number): Promise<ConformanceAppSettlementObligation | null>
    putSettlement(seq: number, value: ConformanceAppSettlementObligation | null): Promise<void>
    events(): Promise<Array<ConformancePersistenceEvent>>
    putEvents(events: Array<ConformancePersistenceEvent>): Promise<void>
    ackEvent(id: string): Promise<void>
  }
  clearTransport(): Promise<void> // preserves owed outcomes/Welcomes, fork evidence and unacked events
}

export type ConformanceGroupStores<
  TTx extends ConformanceGroupTransaction,
  Position extends string = string,
> = {
  tx: TTx
  checkpoints: ConformanceCheckpointStore<Position>
  lifetime: {
    load(): Promise<ConformanceGroupLifetime | null>
    save(value: ConformanceGroupLifetime): Promise<void>
  }
  trust: {
    load(): Promise<ConformanceGroupRecoveryTrust | null>
    save(value: ConformanceGroupRecoveryTrust): Promise<void>
  }
  incarnation(incarnation: number): ConformanceIncarnationStores<Position>
}

export type ConformanceGroupTransition = {
  groupID: string
  mutationID: string
  expected: { revision: number; activeIncarnation: number | null } | null
}

export type ConformanceStateMetadata = ConformanceGroupKey & {
  version: number
  deleted: boolean
  terminal: boolean
  initialIdentity: ConformanceEpochIdentity | null
}
export type ConformanceAccountedGroupObservation<Position extends string = string> = {
  mutationID: string
  condition?: ConformanceGroupCondition | null
  lifetime: ConformanceGroupLifetime | null
  lifetimeStatus: 'missing' | 'readable' | 'unreadable'
  metadata: Array<ConformanceStateMetadata>
  metadataStatus: 'missing' | 'readable' | 'unreadable'
  trust: ConformanceGroupRecoveryTrust | null
  trustStatus: 'missing' | 'readable' | 'unreadable' | 'spent-set-corrupt'
  activeKey: ConformanceGroupKey | null
  activeVersion: number | null
  control: ConformanceControlSnapshot<Position> | null
  controlStatus: 'missing' | 'readable' | 'unreadable'
  stateStatus: 'missing' | 'null' | 'deleted' | 'readable' | 'unreadable' | 'unobserved'
  terminal: boolean | null
}
export type ConformanceEntryReads<Position extends string = string> = {
  appDrainExemptions(incarnation: number): Promise<Array<ConformanceAppDrainExemption>>
  appDrainNotices(): Promise<Array<ConformanceAppDrainNotice>>
  appFrameDone(
    incarnation: number,
    frame: { id: string; topicID: string; position: string },
  ): Promise<{ frameID: string; topicID: string; position: string } | null>
  anchor(incarnation: number): Promise<ConformanceAnchorSlot | null>
  outbox(incarnation: number): Promise<Array<ConformanceStorageAppOutboxEntry>>
  settlement(incarnation: number, seq: number): Promise<ConformanceAppSettlementObligation | null>
  checkpoints(): Promise<Array<ConformanceCheckpointRecord<Position>>>
  lifetime(): Promise<ConformanceGroupLifetime | null>
  trust(): Promise<ConformanceGroupRecoveryTrust | null>
  metadata(incarnation: number): Promise<ConformanceStateMetadata | null>
  state(incarnation: number): Promise<ConformanceGroupStateRecord | null>
  control(incarnation: number): Promise<ConformanceControlSnapshot<Position>>
  events(incarnation: number): Promise<Array<ConformancePersistenceEvent>>
  appFrame(
    incarnation: number,
    id: string,
  ): Promise<{
    pending: ConformanceStoragePendingAppFrame | null
    poison: ConformanceAppPoisonRecord | null
  }>
  pendingFrames(incarnation: number): Promise<Array<ConformanceStoragePendingAppFrame>>
  appCursor(incarnation: number, topicID: string): Promise<string | null>
  controlMutation(incarnation: number): Promise<string | null>
  diagnoseState(
    incarnation: number,
  ): Promise<'missing' | 'null' | 'deleted' | 'readable' | 'unreadable'>
}
export type ConformanceClosingDomain = {
  states: Array<ConformanceGroupStateRecord>
  lifetime: ConformanceGroupLifetime | null
}
export type ConformanceClosingPreparation = {
  discard(mutationID: string): void
  freeze<TPrepared extends ConformancePrepared<unknown>>(request: {
    source: ConformanceGroupKey
    reason: 'terminal' | 'switch' | 'readmission' | 'delete' | 'successor'
    prepared: TPrepared
    domain: ConformanceClosingDomain
  }): Promise<TPrepared>
}
export type ConformancePrepared<T> = {
  expected: ConformanceGroupTransition['expected']
  mutationID?: string
  closing?: { mutationID: string }
  value: T
}
export type ConformanceEntryCapability<TTx extends ConformanceGroupTransaction> = {
  finaliseCertifiedApp(key: ConformanceGroupKey, seq: number): Promise<void>
  writeVersion(groupID: string): number
  assertRoot(): void
  observe(
    groupID: string,
    onProof: (observation: ConformanceAccountedGroupObservation) => void,
    afterRelease?: (observation: ConformanceAccountedGroupObservation) => void,
    prepare?: (observation: ConformanceAccountedGroupObservation) => Promise<void>,
  ): () => void

  read<T>(groupID: string, fn: (reads: ConformanceEntryReads) => Promise<T>): Promise<T>
  run<P, T>(
    request: Pick<ConformanceGroupTransition, 'groupID' | 'mutationID'>,
    prepare: (
      reads: ConformanceEntryReads,
      closing: ConformanceClosingPreparation,
    ) => Promise<ConformancePrepared<P>>,
    work: (stores: ConformanceGroupStores<TTx>, prepared: P) => Promise<T>,
  ): Promise<T>
}

export type ConformanceGroupPersistence<
  TTx extends ConformanceGroupTransaction,
  Position extends string = string,
> = {
  listAppDrainNotices(groupID: string): Promise<Array<ConformanceAppDrainNotice>>
  ackAppDrainNotice(groupID: string, id: string): Promise<void>
  load(groupID: string): Promise<ConformanceGroupLifetime | null>
  loadState(key: ConformanceGroupKey): Promise<ConformanceGroupStateRecord | null>
  readEvidence(key: ConformanceGroupKey): Promise<{
    source: {
      key: ConformanceGroupKey
      stateVersion: number
      identity: ConformanceEpochIdentity | null
    }
    applied: ConformanceControlSnapshot<Position>['applied']
    cursor: ConformanceControlSnapshot<Position>['cursor']
    terminal: boolean
  }>
  loadTrust(groupID: string): Promise<ConformanceGroupRecoveryTrust | null>
  list(): Promise<Array<ConformanceGroupLifetime>>
  ports(key: ConformanceGroupKey): ConformanceGroupPersistencePorts<Position>
  transition<TValue>(
    change: ConformanceGroupTransition,
    work: (stores: ConformanceGroupStores<TTx, Position>) => Promise<TValue>,
  ): Promise<TValue>
  resolve(groupID: string, mutationID: string): Promise<'committed' | 'rolled-back'>
}

export type ConformanceGroupPersistencePorts<Position extends string = string> = {
  key: ConformanceGroupKey
  control: ConformanceControlStore<Position>
  outbox: ConformanceStorageAppOutbox
  anchor: ConformanceAnchorStore
  cursor: ConformanceAppCursorStore
}

export type ConformanceOwnershipContextPort = {
  run<T>(token: object, fn: () => T): T
  get(): object | undefined
}

export type ConformanceAtRestCodec = {
  seal(plaintext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>
  open(ciphertext: Uint8Array, aad: Uint8Array): Promise<Uint8Array>
}

export type ConformanceTransactionHookSettlement = {
  settle(outcome: 'committed' | 'rolled-back'): void
}

export type ConformanceOutcomeAwareTransactionOptions = {
  onUnknown(settlement: ConformanceTransactionHookSettlement): void
}

export type ConformanceMemoryStoreRows = Record<string, Map<string, unknown>>

export type ConformanceMemoryTransaction = ConformanceGroupTransaction & {
  rows: ConformanceMemoryStoreRows
}

export type ConformanceMemoryDatabase = {
  writeVersion(groupID: string): number
  transact<TValue>(
    scope: { groupID: string | null; devicePackages: boolean },
    fn: (tx: ConformanceMemoryTransaction) => Promise<TValue>,
    options?: ConformanceOutcomeAwareTransactionOptions,
  ): Promise<TValue>
  completionBarrier(scope: { groupID: string | null; devicePackages: boolean }): Promise<void>
  snapshot(): ConformanceMemoryStoreRows
}

export type ConformanceDeviceRecord = {
  revision: number
  mutationID: string
  restoreWork: ConformanceRestoreWork | null
}

export type ConformanceHubCleanupRow = ConformancePackageUse & {
  id: string
  ownerDID: string
  groupID: string | null
  notAfter: number
}

export type ConformanceRestoreWork = {
  id: string
  stage: 'invalidate' | 'rotate' | 'groups'
  remainingGroups: Array<string>
}

export type ConformanceDeviceStores<
  TTx extends ConformanceGroupTransaction,
  Position extends string = string,
> = {
  tx: TTx
  group: ConformanceGroupStores<TTx, Position> | null
  ordinary(sourceID: string): ConformanceKeyPackagePoolStore
  lastResort(sourceID: string): ConformanceLastResortStore
  cleanup: {
    list(): Promise<Array<ConformanceHubCleanupRow>>
    put(row: ConformanceHubCleanupRow): Promise<void>
    remove(id: string): Promise<void>
  }
  restore: {
    load(): Promise<ConformanceRestoreWork | null>
    save(work: ConformanceRestoreWork | null): Promise<void>
  }
}

export type ConformanceDevicePersistence<
  TTx extends ConformanceGroupTransaction,
  Position extends string = string,
> = {
  providerID: string
  ownerDID: string
  groups: ConformanceGroupPersistence<TTx, Position>
  load(): Promise<ConformanceDeviceRecord>
  transition<TValue>(
    change: {
      mutationID: string
      expectedRevision: number
      group: ConformanceGroupTransition | null
    },
    work: (stores: ConformanceDeviceStores<TTx, Position>) => Promise<TValue>,
  ): Promise<TValue>
  resolve(mutationID: string): Promise<'committed' | 'rolled-back'>
}

export type ConformanceTransactionalGroupEffects<TTx extends ConformanceGroupTransaction> = {
  outbox?(tx: TTx, event: ConformanceAppStatusEvent): Promise<void>
  delete?(tx: TTx, key: ConformanceGroupKey): Promise<void>
}

export type ConformanceRawStoredRecord = {
  groupID: string
  incarnation: number | null
  namespace: string
  recordID: string
  key: string
  bytes: Uint8Array
}

export type ConformancePendingCommitFault = {
  rejected: Promise<void>
  barrierWaiting: Promise<void>
  finish(outcome: 'commit' | 'rollback'): Promise<void>
}

type ConformanceFixtureGroupStores<TPorts> = TPorts extends {
  device: {
    groups: {
      transition(change: never, work: (stores: infer TStores) => Promise<unknown>): Promise<unknown>
    }
  }
}
  ? TStores
  : never

type ConformanceFixtureDeviceStores<TPorts> = TPorts extends {
  device: {
    transition(change: never, work: (stores: infer TStores) => Promise<unknown>): Promise<unknown>
  }
}
  ? TStores
  : never

export type ConformancePersistenceFixture<TPorts> = {
  entry(): Pick<
    ConformanceEntryCapability<
      ConformanceFixtureGroupStores<TPorts> extends {
        tx: infer TTx extends ConformanceGroupTransaction
      }
        ? TTx
        : never
    >,
    'read' | 'run' | 'writeVersion'
  >
  constructPrepareStores(key: ConformanceGroupKey): ConformanceFixtureGroupStores<TPorts>
  ports: TPorts
  reopen(): Promise<TPorts>
  reopenWithoutBarrier(): Promise<TPorts>
  failNext(point: 'after-first-write' | 'before-commit' | 'status-read'): void
  commitThenReject(): void
  rejectCommitPending(): ConformancePendingCommitFault
  holdNextSeal(): { reached: Promise<void>; release(): void }
  failNextSeal(error?: Error): void
  holdNextOpen(): { started: Promise<void>; release(): void }
  failNextOpen(error?: Error): void
  probeCodec(fn: (phase: string) => Promise<void>): void
  onPhase(
    phase: 'prepare' | 'work' | 'effects' | 'finalise' | 'account' | 'proof' | 'hook' | 'retry',
    fn: () => Promise<void> | void,
  ): void
  readWith<T>(fn: (stores: ConformanceFixtureDeviceStores<TPorts>) => Promise<T>): Promise<T>
  combinedWith(signal: AbortSignal): Promise<void>
  retryNextTransition(): void
  forceOwnerMarker(
    owner: { groupID: string } | { ownerDID: string },
    marker: { mutationID: string; revision: number },
  ): Promise<void>
  deleteCommittedRow(namespace: string, key: string): Promise<void>
  constructGroupStores(
    tx: ConformanceFixtureGroupStores<TPorts> extends { tx: infer TTx } ? TTx : never,
    key: ConformanceGroupKey,
  ): ConformanceFixtureGroupStores<TPorts>
  inspectRows(): Promise<ConformanceMemoryStoreRows>
  inspectRawBytes(): Promise<Array<ConformanceRawStoredRecord>>
  inspectSideRow(key: string): Promise<Uint8Array | null>
  mutateStoredRecord(
    namespace: string,
    key: string,
    mutate: (bytes: Uint8Array) => Uint8Array,
  ): Promise<void>
  swapStoredRecords(namespace: string, keyA: string, keyB: string): Promise<void>
  setTime(now: number): void
  advanceTime(ms: number): Promise<void>
  close(): Promise<void>
}

export type ConformancePreOpenAppFrameRef = ConformanceGroupKey & {
  id: string
  protocol: string
  topicID: string
  segment: number
  position: string // segment = anchor epoch
}

export type ConformanceOpenAppInput = {
  frame: ConformancePreOpenAppFrameRef
  ciphertext: Uint8Array
  expectedAAD?: Uint8Array
}
export type ConformanceOpenAppResult =
  | { kind: 'opened'; record: ConformanceStoragePendingAppFrame; handleEpoch: number }
  | {
      kind: 'refused'
      frame: ConformancePreOpenAppFrameRef
      reason: 'malformed-plaintext'
      keyConsumed: true
    }
  | {
      kind: 'refused'
      frame: ConformancePreOpenAppFrameRef
      reason: 'invalid-ciphertext' | 'wrong-aad' | 'duplicate' | 'invalid-position'
      keyConsumed: false
    }
  | {
      kind: 'refused'
      frame: ConformancePreOpenAppFrameRef
      reason: 'past-epoch'
      keyConsumed: false
      frameEpoch: number
      handleEpoch: number
    }
  | {
      kind: 'held'
      frame: ConformancePreOpenAppFrameRef
      reason: 'future-epoch'
      frameEpoch: number
      handleEpoch: number
    }
  | { kind: 'held'; frame: ConformancePreOpenAppFrameRef; reason: 'unsupported-version' }
export type ConformanceHandlerCompletion<TTx extends ConformanceGroupTransaction> = {
  key: ConformanceGroupKey
  complete(ids: Array<string>): Promise<void>
  transact(
    ids: Array<string>,
    handle: (tx: TTx, records: Array<ConformanceStoragePendingAppFrame>) => Promise<void>,
  ): Promise<void>
}

export type ConformancePendingAppFrames = ConformancePendingDrain & {
  /** Completed IDs are never listed again, including after restart. */
  list(): Promise<Array<ConformanceStoragePendingAppFrame>>
  complete(id: string): Promise<void>
}

export type RegistryLeaseFixture = {
  rotate(): Promise<void>
  admission(): ConformanceSendAdmission
  openEphemeral(frames: Array<{ ciphertext: Uint8Array; expectedAAD: Uint8Array }>): Promise<
    Array<
      | {
          kind: 'opened'
          payload: Uint8Array
          senderDID?: string
          aad: Uint8Array
          frameEpoch: number
          handleEpoch: number
        }
      | {
          kind: 'refused'
          reason: 'past-epoch' | 'future-epoch'
          frameEpoch: number
          handleEpoch: number
        }
      | {
          kind: 'refused'
          reason:
            | 'log-intent'
            | 'consumed'
            | 'closed-epoch'
            | 'generation-bound'
            | 'capacity'
            | 'invalid'
          error?: unknown
        }
    >
  >
  receiveRebuilds(): number
  advanceEpoch(): Promise<void>
  jumpEpochs(count: number): Promise<void>
  removePeer(): Promise<void>
  switchIncarnation(): Promise<void>
  setUnavailable(): Promise<void>
  peerAccess(): Promise<{
    key: ConformanceGroupKey
    epoch(): number
    seal(
      plaintext: Uint8Array,
      opts: { aad: Uint8Array; intent: 'log' | 'ephemeral' },
    ): ReturnType<RegistryLeaseFixture['sealEphemeral']>
    receive: RegistryLeaseFixture['openEphemeral']
    runtime: {
      snapshot():
        | (ConformanceEpochIdentity & {
            available: boolean
            members: ReadonlySet<string>
            stateVersion: number
          })
        | null
      onEpochChanged(
        listener: (
          snapshot:
            | (ConformanceEpochIdentity & {
                available: boolean
                members: ReadonlySet<string>
                stateVersion: number
              })
            | null,
        ) => void,
      ): () => void
    }
  }>
  sealEphemeral(
    plaintext?: Uint8Array,
  ): Promise<{ ciphertext: Uint8Array; epoch: number; generation: number }>
  sealDurable(
    plaintext?: Uint8Array,
  ): Promise<{ ciphertext: Uint8Array; epoch: number; generation: number }>
  failNextEncrypt(when: 'throw-before' | 'throw-after'): void
  blockNextEncrypt(): { started: Promise<void>; release(): void }
  openDurable(): Promise<Array<ConformanceOpenAppResult>>
  lease(): {
    identity: ConformanceEpochIdentity
    limit: number
    own: number
    storedGeneration: number
  } | null
  storedGeneration(): Promise<number>
  rawRestoreEncrypt(): Promise<number>
  transactions(): number
  restores(): number
  inspectRows(): Promise<ConformanceMemoryStoreRows>
  dropOwner(): Promise<void>
  reopen(): Promise<void>
  close(): Promise<void>
  drainMaintenance(): Promise<void>
  blockMaintenance(): { started: Promise<void>; release(): void }
  forceStoredGeneration(generation: number): Promise<void>
  writeElsewhere(kind: 'receive' | 'proposal' | 'control' | 'cursor'): Promise<void>
  holdSafety(reason: 'fork-halted' | 'recovery-unavailable' | 'spent-set-corrupt'): Promise<void>
}

export type RegistryCryptoFixture = {
  prepareAppDrainAdoption(): Promise<{ transition: string; adopt(): Promise<void> }>
  clearTransport(): Promise<void>
  key: ConformanceGroupKey
  topicID: string
  senderDID: string
  access(): Promise<{
    openBatch(frames: Array<ConformanceOpenAppInput>): Promise<Array<ConformanceOpenAppResult>>
    pending: ConformancePendingAppFrames
  }>
  crypto(): Promise<
    ConformanceGroupCrypto & {
      unwrap(params: {
        bytes: Uint8Array
        frame?: ConformancePreOpenAppFrameRef
        expectedAAD?: Uint8Array
      }): ConformanceUnwrapResult | Promise<ConformanceUnwrapResult>
      unwrapBatch(frames: Array<ConformanceOpenAppInput>): Promise<Array<ConformanceOpenAppResult>>
      pending: ConformancePendingAppFrames
    }
  >
  seal(plaintext: Uint8Array, aad?: Uint8Array): Promise<Uint8Array>
  sealAhead(plaintext: Uint8Array): Promise<Uint8Array>
  advanceRegistry(): Promise<void>
  frame(ciphertext: Uint8Array, position: string): ConformancePreOpenAppFrameRef
  armNextWorkFault(point: 'after-first-write' | 'commit-then-reject'): {
    mutationID: Promise<string>
  }
  resolve(mutationID: string): Promise<'committed' | 'rolled-back'>
  inspectRows(): Promise<Record<string, Map<string, unknown>>>
  reopen(): Promise<RegistryCryptoFixture>
  close(): Promise<void>
}
export type ConformanceStorageAppFrameRef = ConformancePreOpenAppFrameRef & { procedure: string }

export type ConformanceStoragePendingAppFrame = {
  frame: ConformanceStorageAppFrameRef
  payload: Uint8Array
  senderDID: string
  epoch: number
  idempotencyKey: string
}

export type ConformanceAppPoisonRecord = {
  frame: ConformancePreOpenAppFrameRef
  reason: string
  keyConsumed: boolean
}

export type ConformanceAppAttempt = {
  incarnation: number
  epoch: number
  floor: string | null
  attempts: number
  publishID: string
  segment: number
  topicID: string
}

export type ConformanceStorageAppOutboxEntry = {
  seq: number
  protocol: string
  prc: string
  data: Uint8Array
  lastAttempt: ConformanceAppAttempt | null
  status: 'accepted' | 'failed'
}

export type ConformanceStorageAppOutbox = {
  put(entry: ConformanceStorageAppOutboxEntry): Promise<void>
  list(): Promise<Array<ConformanceStorageAppOutboxEntry>>
  /** Exact repeats succeed without mutation. New proofs check captured expectations under ownership. */
  recordSettlement(
    seq: number,
    obligation: ConformanceAppSettlementObligation,
    expected: ConformanceAppSettlementExpected,
  ): Promise<ConformanceAppSettlementResult>
  loadSettlement(seq: number): Promise<ConformanceAppSettlementObligation | null>
  remove(seq: number, outcome?: ConformanceAppPublicationOutcome): Promise<void>
  clear(): Promise<void>
  events(): Promise<Array<ConformanceAppStatusEvent>>
  ackEvent(id: string): Promise<void>
}

export type ConformanceAppPublicationOutcome = {
  incarnation: number
  segment: number
  topicID: string
  position: string
}

export type ConformanceAppSettlementObligation = {
  sequenceID: string
  attemptID: string
  topicID: string
  outcome: 'published'
}

export type ConformanceAppSettlementExpected = {
  identity: ConformanceEpochIdentity
  stateVersion: number
  attemptID: string
}

export type ConformanceAppSettlementResult =
  | { recorded: true }
  | {
      recorded: false
      reason: 'identity-changed' | 'state-version-changed' | 'attempt-changed' | 'entry-missing'
    }

export type ConformanceAppStatusEvent = ConformanceGroupKey & {
  id: string
  entry: ConformanceStorageAppOutboxEntry
} & (
    | { kind: 'accepted' }
    | { kind: 'published'; occurrence: ConformanceAppPublicationOutcome }
    | {
        kind: 'failed'
        reason: 'incarnation-abandoned' | 'removed' | 'deleted' | 'database-restored'
        nextIncarnation?: number
      }
  )

export type {
  ConformanceForkHalt,
  ConformanceGroupForkEvidence,
  ConformanceGroupSafetyEvent,
  ConformanceRecoveryUnavailableEvent,
} from './control-store.js'

export type ConformanceReportCoverage =
  | { kind: 'complete' }
  | {
      kind: 'partial'
      reasons: Array<
        'pre-journal-history' | 'retention-gap' | 'unknown-ancestry' | 'ephemeral-uncovered'
      >
    }
export type ConformanceBranchAbandonedEvent = ConformanceGroupKey & {
  id: string
  kind: 'branch-abandoned'
  noticeID: string | null
  epochs: { from: number; through: number } | 'unknown'
  ownMessages: Array<{ id: string; epoch: number; authHash: string }>
  othersSeen: number
  membersAdded: Array<string>
  membersRemoved: Array<string>
  coverage: {
    ancestry: ConformanceReportCoverage
    ownMessages: ConformanceReportCoverage
    othersSeen: ConformanceReportCoverage
    membership: ConformanceReportCoverage
    ephemeral: ConformanceReportCoverage
  }
}

export type ConformancePersistenceEvent =
  | ConformanceBranchAbandonedEvent
  | ConformanceAppStatusEvent
  | ConformanceGroupSafetyEvent
  | ConformanceRecoveryUnavailableEvent
  | ConformanceGroupConditionEvent

export type StorageTestPorts<TTx extends ConformanceGroupTransaction> =
  ConformanceCheckpointPreparation & {
    device: ConformanceDevicePersistence<TTx>
    packages: ConformanceDevicePackageAdapters
    packageStores(sourceID: string): {
      ordinary: ConformanceKeyPackagePoolStore
      lastResort: ConformanceLastResortStore
    }
  }
export type HandlerConformancePorts<TTx extends ConformanceGroupTransaction> =
  StorageTestPorts<TTx> & {
    completion(key: ConformanceGroupKey): ConformanceHandlerCompletion<TTx>
    crypto(key: ConformanceGroupKey): ConformanceGroupCrypto
  }

export type HandlerConformanceParams<TTx extends ConformanceGroupTransaction> = Omit<
  StorageConformanceParams<TTx>,
  'createFixture'
> & {
  createFixture(
    id: string,
    options?: FixtureOptions<TTx>,
  ): Promise<ConformancePersistenceFixture<HandlerConformancePorts<TTx>>>
}

export type FixtureOptions<TTx extends ConformanceGroupTransaction> = {
  effects?: ConformanceTransactionalGroupEffects<TTx>
  ownershipContext?: ConformanceOwnershipContextPort
}

export type StorageConformanceParams<TTx extends ConformanceGroupTransaction> = {
  label: string
  ownershipContext?: () => ConformanceOwnershipContextPort
  lowerEpochCandidate(groupID: string): Promise<{
    state: ConformanceGroupStateRecord & { deleted: false }
    trust: ConformanceGroupRecoveryTrust
  }>
  writeSideRow(tx: TTx, key: string, bytes: Uint8Array): Promise<void>
  createFixture(
    id: string,
    options?: FixtureOptions<TTx>,
  ): Promise<ConformancePersistenceFixture<StorageTestPorts<TTx>>>
}

export type GroupStorageConformanceParams<TTx extends ConformanceGroupTransaction> = Omit<
  StorageConformanceParams<TTx>,
  'createFixture'
> & {
  ownGenerationRegression(record: ConformanceGroupStateRecord & { deleted: false }): Promise<{
    advanced: ConformanceGroupStateRecord & { deleted: false }
    regressed: ConformanceGroupStateRecord & { deleted: false }
  }>
  createFixture(
    id: string,
    options?: FixtureOptions<TTx>,
  ): Promise<
    ConformancePersistenceFixture<StorageTestPorts<TTx>> & {
      armWorkFault(
        mutationID: string,
        point: 'pending',
      ): Pick<ConformancePendingCommitFault, 'rejected' | 'finish'>
      armWorkFault(
        mutationID: string,
        point: 'after-first-write' | 'before-commit' | 'commit-then-reject',
      ): void
      holdProof(mutationID: string): { started: Promise<void>; release(): void }
    }
  >
}

export type { ConformanceForkNotice, ConformanceForkNoticeEvent } from './fork-notice.js'
export type {
  ConformanceManualRecoveryRecord,
  ConformanceManualRecoveryStatus,
  ConformancePersistedManualRecovery,
} from './manual-recovery.js'

export type ConformanceSourceBoundary =
  | 'private-restore'
  | 'open'
  | 'seal'
  | 'sign'
  | 'export'
  | 'derive'
  | 'fetch'
  | 'publish'
export type ConformanceSourceCounts = Record<ConformanceSourceBoundary, number>
export type ConformanceBoundaryPause = { entered: Promise<void>; release(): void }
