/**
 * The `@kumiai/rpc` consumer ports implemented over `@kumiai/mls`.
 *
 * ## Why this is its own package
 *
 * `@kumiai/rpc` does not depend on `@kumiai/mls` and must not: it owns transport and
 * orchestration, and its whole design rests on never importing MLS — `GroupCrypto` and
 * `GroupMLS` exist precisely so the consumer supplies that half. `@kumiai/mls` in turn does
 * not depend on `@kumiai/rpc`: it is the crypto core, and a group library that imported an
 * RPC package's types would invert the stack.
 *
 * So the implementation of one package's ports over the other's handle belongs above both,
 * and it is a real implementation rather than a fixture: it is what a host wires, and it is
 * the only place where the two contracts are checked against each other by a compiler. Living
 * in `rpc/src` as a default would give rpc an MLS dependency; living in `mls/src` would mean
 * writing the port shape from memory with nothing to verify it against, which is the exact
 * failure mode the seam already has.
 *
 * @module mls-rpc
 */

export { GroupRestoreError as InvalidCandidateError } from '@kumiai/mls'
export type {
  AbandonedEpochRange,
  AppPublicationPort,
  AppPublicationSnapshot,
  BranchAbandonedEvent,
  BranchReportCoverage,
  CheckpointStore,
  ControlAdoptionPort,
  DurableHandler,
  ForkHalt,
  GroupHandlerMetadata,
  GroupProcedureHandlers,
  GroupSafetyEvent,
  HandlerCompletion,
  ManualRecoveryRecord,
  ManualRecoveryStatus,
  MetadataHandler,
  PersistedManualRecovery,
  PreparedAppPublication,
  RecoverySource,
  RecoveryUnavailableEvent,
  SafetyHold,
  SuccessorTombstone,
} from '@kumiai/rpc'
export { InvalidAppEntryError } from '@kumiai/rpc'

export {
  type ControlRead,
  type GroupReadSnapshot,
  guardedReplace,
  type HandleAccess,
  type PersistContext,
  retainsKnownEffects,
  type SimpleHandleAccessParams,
  simpleHandleAccess,
  type UnmanagedControlHandleAccess,
  type UnmanagedControlReadScope,
  type UnmanagedHandleAccess,
} from './access.js'
export { createRegistryAppPublication } from './app-publication.js'
export { type ApplyCommitParams, type ApplyCommitResult, applyCommit } from './apply-commit.js'
export {
  type AutoRotationCandidate,
  autoRotationRequest,
  buildKeyRotation,
  createAutoRotationScheduler,
  decodeAutoRotationCandidate,
  isAutoRotation,
} from './auto-rotation.js'
export { incrementOthersSeen, recordOwnBranchMessage } from './branch-history.js'
export { createBufferedEpochInspection } from './buffered-epochs.js'
export { createCheckpointPort, createCheckpointService } from './checkpoint.js'
export { createControlAdoptionPort } from './control-adoption.js'
export {
  createControlBuildPort,
  createPersistenceBuildSaver,
  type SaveControlBuild,
} from './control-build.js'
export {
  type ControlJournal,
  decodeControlJournal,
  encodeControlJournal,
  ownCommitTransition,
} from './control-journal.js'
export { createControlValidationPort } from './control-validation.js'
export type { DeriveEntryKeyParams, OpenEntriesParams, SealEntriesParams } from './crypto.js'
export {
  createGroupCrypto,
  deriveEntryKey,
  ENTRY_SEAL_LABEL,
  type GroupCryptoParams,
  openEntries,
  sealEntries,
} from './crypto.js'
export { groupDurableVersion } from './durable-clock.js'
export { bindEvictionFencing } from './eviction-fencing.js'
export {
  admitHandleEviction,
  bindEvictionSubmission,
  captureEvictionReport,
  settleEvictionSubmission,
} from './eviction-report.js'
export { createGroupBatchScheduler } from './group-batch.js'
export { bindGroupBatchOptions, groupBatchFor } from './group-batch-binding.js'
export { createHandlerCompletion, handlerCompletionForEntry } from './handler-completion.js'
export {
  type LegacyCommitJournalBoundary,
  LegacyControlActivationError,
  LegacyJournalDecisionRequiredError,
} from './legacy-control-migration.js'
export { createManualRecoveryStore, type ManualRecoveryStore } from './manual-recovery.js'
export {
  createGroupMLS,
  createLedgerEntrySlot,
  deriveRecoverySecret,
  type GroupMLSDependencies,
  type GroupMLSParams,
  type LedgerEntrySlot,
  RECOVERY_LABEL,
  type RecoveryAdoptionDependencies,
  type RecoveryRouting,
} from './mls.js'
export { MLSEncryptor, type MLSEncryptorParams } from './mls-encryptor.js'
export { drainStoredOpened, registryRetainedIngress } from './opened-delivery.js'
export type {
  EntryKind,
  EntryPhase,
  OwnerEntry,
  OwnerQueues,
  OwnerScopes,
  ProofOutcome,
  WriteTarget,
} from './owner-queue.js'
export {
  BackupRestoreDeclarationError,
  DisplacedGroupHandleError,
  ForkReportRefusedError,
  GroupControlUnsettledError,
  GroupStateConflictError,
  GroupStateUncertainError,
  GroupUnavailableError,
  type GroupUnavailableReason,
  KeyRetentionRangeError,
  ManualRecoveryUnavailableError,
  NonRootProviderError,
  OutboxReplacementError,
  PersistencePhaseError,
  ReentrantOwnershipError,
  RegistryRecoveryReplacementError,
  type RegistryResyncRefusalReason,
  RegistryResyncRefusedError,
  RegistryRetireHookError,
  RegistryRetiringError,
  RegistrySourceMovedError,
  type SeedAdmissionRefusalReason,
  SeedAdmissionRefusedError,
  SpentSetCorruptError,
  StorageOutcomeUnknownError,
  SubmissionFenceError,
} from './persistence-errors.js'
export type {
  AppAttempt,
  AppFrameRef,
  AppOutbox,
  AppOutboxEntry,
  AppPoisonRecord,
  AppPublicationOutcome,
  AppSettlementExpected,
  AppSettlementObligation,
  AppSettlementResult,
  AppStatusEvent,
  AtRestCodec,
  DevicePackageAdapters,
  DevicePersistence,
  DeviceRecord,
  DeviceStores,
  EpochIdentity,
  GroupBatchOptions,
  GroupForkEvidence,
  GroupKey,
  GroupLifetime,
  GroupPersistence,
  GroupPersistencePorts,
  GroupRecoveryTrust,
  GroupStateRecord,
  GroupStores,
  GroupTransaction,
  GroupTransition,
  HubCleanupRow,
  IncarnationStores,
  MemoryDatabase,
  MemoryStoreRows,
  MemoryTransaction,
  OpenAppInput,
  OpenAppResult,
  OutcomeAwareTransactionOptions,
  OwnershipContextPort,
  PackageUse,
  PendingAppFrame,
  PendingAppFrames,
  PendingCommitFault,
  PersistenceEvent,
  PersistenceFixture,
  PreOpenAppFrameRef,
  RawStoredRecord,
  RestoreWork,
  TransactionalGroupEffects,
  TransactionHookSettlement,
} from './persistence-types.js'
export { MAX_OPEN_BATCH_FRAMES, RECEIVE_SAVE_ATTEMPTS } from './persistence-types.js'
export {
  type AuthenticateRecoveryReplyParams,
  authenticateRecoveryReply,
  buildRecoveryCandidate,
  type CapturedRecoveryEnvironment,
  createRecoveryRequestFromTrust,
  deriveRecoverySecretFromTrust,
  openRecoveryVerdictFromTrust,
  RecoveryCandidateError,
  restoreRecoveryCandidate,
} from './recovery.js'
export { type RegistryConsumers, registryConsumers } from './registry/consumers.js'
export { createRecoveryContinuationPort } from './registry/continuation.js'
export { ApplicationLeaseUnavailableError } from './registry/live-send.js'
export { createGroupHandleRegistry } from './registry/registry.js'
export {
  ackRetiredOutcome,
  finaliseAppSettlements,
  listRetiredOutcomes,
  serveRetiredObligations,
} from './registry/retired.js'
export type { ManagedBuildInput, ManagedInviteParams } from './registry/source-control-commands.js'
export { createRecoverySwitchFactory, toRegistrySwitchWrite } from './registry/switch-write.js'
export type {
  GroupEpochRuntime,
  GroupHandleRegistry,
  GroupHandleRegistryParams,
  GroupRuntimeSnapshot,
  LegacyRegistryRecoverySource,
  LegacyResyncProof,
  ManagedRecoveryCandidate,
  OpenedAppHandlerResolver,
  ReceiveInput,
  ReceiveResult,
  RegistryHandleAccess,
  RegistryOpenedHandlerOptions,
  RegistryRecoverySource,
  RegistrySwitchParams,
  RegistrySwitchWrite,
  ResyncProof,
  SealedApp,
} from './registry/types.js'
export type { RecoveryEnvironment } from './registry/validation.js'
export { createRegistryGroupMLS, type RegistryGroupMLSParams } from './registry-group-mls.js'
export {
  createRegistryPeer,
  type RecoveryPendingReason,
  type RegistryPeer,
  type RegistryPeerOptions,
  type RegistryPeerParams,
  type RegistryPeerStatus,
} from './registry-peer.js'
export {
  buildRevokeProofOnHandle,
  buildRevokeProofOperation,
  type PublishRevokeProofParams,
  type PublishRevokeResult,
  publishRevokeProof,
  type RevokeJournalOptions,
} from './revoke.js'
export {
  createGroupSafety,
  type GroupSafety,
  type ManualRecovery,
  type RecoveryTarget,
} from './safety.js'
export { runSubmitHooks } from './submit-hooks.js'
