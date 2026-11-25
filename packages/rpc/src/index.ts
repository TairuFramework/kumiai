export {
  type AdmissionContext,
  type AppDrainPrerequisite,
  type CoverageToken,
  type EvictionInstallResult,
  type EvictionPrerequisiteResult,
  EvictionRefused,
  type EvictionReport,
} from './admission.js'
export {
  type AppCompletionCoverage,
  type AppCompletionCoverageBinding,
  type AppCompletionCoverageSource,
  bindAppCompletionCoverage,
  registerAppCompletionCoverage,
} from './app-completion-coverage.js'
export {
  type AppDrainSkipParams,
  AppDrainSourceUnreadableError,
  AppDrainSupersededError,
  AppDrainUnknownExtentError,
  appDrainObligatedProtocols,
  giveUpAppDrain,
} from './app-drain-giveup.js'
export {
  type BufferedControlIntake,
  type BufferedControlPage,
  createBufferedControlIntake,
} from './buffered-control.js'
export { effectiveRecoveryEpochFloor } from './control/rejoin.js'
export {
  bindControlBatch,
  type ControlBatchBinding,
  controlBatch,
  publicControlSnapshot,
  type ReadyControlScope,
} from './control-batch.js'
export { RecoveryTargetBehindError, SavedControlCompatibilityError } from './errors.js'
export { INTERNAL_OPERATION_PREFIX, type InternalOperations } from './peer-types.js'
/**
 * High-level MLS-aware group RPC for Enkaku.
 *
 * @module rpc
 */

export type { LogHub, MailboxHub } from '@kumiai/hub-tunnel'

export type { Anchor, AnchorSlot, AnchorStore } from './anchor.js'
export { type AppAAD, decodeAppAAD, encodeAppAAD } from './app-aad.js'
export {
  type AppBatchBinding,
  appBatch,
  type BatchBudget,
  type BatchKind,
  bindAppBatch,
  type GroupBatchScheduler,
  type StreamingOpenResult,
} from './app-batch.js'
export type { AppCursorStore, AppWindowPruned } from './app-cursor.js'
export {
  bindAppDrainGiveUp,
  bindSourceDrainAdmission,
  sourceDrainAdmission,
} from './app-drain-giveup.js'
export { decodeAppEntry } from './app-entry.js'
export {
  type AppEventPlaintext,
  appFrameIdempotencyKey,
  decodeAppEventPlaintext,
  InvalidAppEntryError,
  isAppLogPosition,
  RETAINED_EPOCHS_DEFAULT,
  RETAINED_EPOCHS_MAX,
} from './app-frame.js'
export { type AppDeliveryResumed, type AppDeliveryStalled, frameID } from './app-lane.js'
export {
  type AppAttempt,
  type AppOutbox,
  type AppOutboxEntry,
  type AppPublicationOutcome,
  type AppSettlementExpected,
  type AppSettlementObligation,
  type AppSettlementResult,
  type AppStatusEvent,
  MAX_APP_ENTRY_BYTES,
} from './app-outbox.js'
export type {
  AppPublicationPort,
  AppPublicationSnapshot,
  PreparedAppPublication,
} from './app-publication.js'
export { checkpointServiceHostMembers, retainForkEvidence } from './checkpoint.js'
export type {
  AbandonedEpochRange,
  BranchAbandonedEvent,
  BranchReportCoverage,
  CheckpointComparison,
  CheckpointCoverage,
  CheckpointFactRecord,
  CheckpointPort,
  CheckpointRecord,
  CheckpointService,
  CheckpointStore,
  ManualRecoveryRecord,
  ManualRecoveryStatus,
  PersistedManualRecovery,
  SuccessorTombstone,
} from './checkpoint-types.js'
export { createCheckpointWorker } from './checkpoint-worker.js'
export {
  type ClassifyCommitParams,
  type CommitClassifierState,
  type CommitDisposition,
  type CommitFrameEvidence,
  classifyCommit,
  digestAppliedCommit,
  UNKNOWN_FRAME_VERSION,
} from './classify.js'
export {
  CommitDeadlineError,
  isHeadMismatch,
  RecoveryRequiredError,
} from './commit.js'
export type { EncodeCommitFrameParams } from './commit-frame.js'
export {
  COMMIT_FRAME_VERSION,
  type CommitFrame,
  decodeCommitFrame,
  encodeCommitFrame,
  isUnsupportedCommitFrameVersion,
  UnsupportedCommitFrameVersionError,
} from './commit-frame.js'
export type {
  ControlBuildPort,
  ControlFrameInput,
  ControlFrameResult,
  FrameControlBuild,
  ManagedBuiltFrame,
  PrepareControlResult,
  SaveControlBuild,
} from './control/build.js'
export type {
  LegacyControlOperation,
  LegacyControlSlot,
  LegacyControlSnapshot,
  LegacyMainJournal,
} from './control/legacy-input.js'
export { type ControlMigrationSource, migrateLegacyControl } from './control/legacy-migration.js'
export { searchOccurrence } from './control/occurrence.js'
export type { HostBuilt, OperationDeps } from './control/operations.js'
export {
  controlSafetyHeld,
  type ForkHalt,
  forkEventID,
  type GroupCondition,
  type GroupConditionEvent,
  type GroupForkEvidence,
  type GroupSafetyEvent,
  isHardControlHold,
  type NotMemberEvidence,
  type RecoveryUnavailableEvent,
  recoveryUnavailableEventID,
  type SafetyHold,
} from './control/safety.js'
export type {
  ControlEvidenceSnapshot,
  ControlFrameValidation,
  ControlHold,
  ControlLogFrame,
  ControlValidation,
  ControlValidationPort,
} from './control/search.js'
export {
  type BuildClosure,
  type ControlSlotDeps,
  closeControlBuild,
  consumeOwnOccurrence,
  controlBuildRef,
} from './control/slot.js'
export {
  applyChanges,
  applyResolved,
  assertCommitOnceChange,
  type CommitOnceWriteContext,
  ControlStoreInvariantError,
  controlAdoptionAllowed,
  controlOccurrenceCoverage,
  controlOwnConsumptionAllowed,
  controlSettled,
  deleteOperationChanges,
  pruneWindow,
  readmissionChanges,
} from './control/store.js'
export type {
  AdoptionExpected,
  AdoptionWrite,
  AdoptionWriteFactory,
  AppliedCommit,
  BuiltCommit,
  CommitCursor,
  ControlAdoptionPort,
  ControlBuildRef,
  ControlChanges,
  ControlSlot,
  ControlSnapshot,
  ControlSource,
  ControlStore,
  EpochIdentity,
  ExternalResponse,
  GroupKey,
  HostLostCommit,
  LegacyRejoinRecord,
  Operation,
  OperationRequest,
  Outcome,
  OwnOccurrence,
  PublicControlSnapshot,
  RecoveryRefusal,
  RejoinRecord,
  StagedAdoption,
  WelcomeObligation,
} from './control/types.js'
export { executableOperations } from './control/types.js'
export { deliverObligations } from './control/welcome.js'
export type {
  GroupCryptoExportSecretParams,
  GroupCryptoUnwrapParams,
  GroupCryptoWrapParams,
  GroupMLSApplyRecoveryParams,
  GroupMLSConfirmationKeyParams,
  GroupMLSCreateRecoveryRequestParams,
  GroupMLSOpenRecoveryVerdictParams,
  GroupMLSOpenSealedLedgerParams,
  GroupMLSProcessCommitParams,
  GroupMLSSealRecoveryVerdictParams,
  PendingRecoveryConfirmationKeyParams,
} from './crypto.js'
export {
  type AppDrainExemption,
  type AppDrainNotice,
  type AppFrameRef,
  AppFrameStorageError,
  type AppliedRecovery,
  type CommitContext,
  type CommitHeader,
  type ExemptionScope,
  type ExportSecretResult,
  FrameEpochError,
  type GroupCrypto,
  type GroupMLS,
  type GroupUnwrapResult,
  isAppFrameStorageError,
  isMissingLedgerEntries,
  type LegacyPendingRecovery,
  type OpenAppInput,
  type OpenAppResult,
  type OpenedRecoveryVerdict,
  type PendingAppFrame,
  type PendingAppFrames,
  type PendingRecovery,
  type PreOpenAppFrameRef,
  type ProcessCommitResult,
  type RecoveryCommitValidation,
  type RecoveryConfirmationBinding,
  type RecoveryConfirmationKey,
  type RecoveryRefusalReason,
  type RecoveryVerdict,
  type RestoredPendingRecovery,
  type RosterEntry,
  type SealEntriesResult,
  type SendAdmission,
  sortPendingAppFrames,
  type VerifiedRecoveryRequest,
} from './crypto.js'
export {
  asDeliveryPosition,
  asLogPosition,
  compareLogPositions,
  type DeliveryPosition,
  type LogPosition,
} from './cursor.js'
export type { PendingAppDrain } from './drain-coordinator.js'
export type { DrainOperationHandle } from './drain-operation.js'
export {
  bindDurableClock,
  type DurableClock,
  DurableClockError,
  durableClockOf,
} from './durable-clock.js'
export {
  AppEntryTooLargeError,
  AppOutboxFullError,
  ControlSafetyImmutableError,
  ControlWriteNotCommittedError,
  type GroupConditionErrorParams,
  GroupControlUnsettledError,
  GroupQuiescedError,
  GroupSafetyHeldError,
  OperationOutcomeError,
  type OperationOutcomeErrorParams,
  OperationRejectedError,
  PeerDisposedError,
  PeerRemovedError,
  SendNotAdmissibleError,
  SpentSetCorruptError,
  StorageOutcomeUnknownError,
} from './errors.js'
export {
  type CheckpointStatement,
  type CoverageGapReason,
  type ForkBranch,
  type ForkNotice,
  type ForkNoticeEvent,
  foldForkNotices,
  forkNoticeEmissions,
  type OwnBranchMessage,
  type ReportCoverage,
} from './fork-notice.js'
export { assertFrameFits, FrameTooLargeError } from './frame-size.js'
export type {
  GroupTransaction,
  HandlerCompletion,
  SubmitContext,
  SubmitHook,
  TransactionWriteOutcome,
} from './handler-completion.js'
export {
  combineDurableHandlers,
  type DurableHandler,
  type GroupHandlerMetadata,
  type GroupProcedureHandlers,
  groupHandlerMetadata,
  type MetadataHandler,
} from './handlers.js'
export {
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_MAGIC,
  HANDSHAKE_VERSION,
  type HandshakeKind,
} from './handshake.js'
export type { ReceiveLaneEnded, SubscribeFailure } from './hub-mux.js'
export type { CreateLedgerEntryResolverParams } from './ledger-entries.js'
export {
  createLedgerEntryResolver,
  DeliveredEntryCopyError,
  decodeLedgerEntries,
  encodeLedgerEntries,
  LEDGER_ENTRIES_VERSION,
  LedgerEntryRefusedError,
  UnsupportedLedgerEntriesVersionError,
} from './ledger-entries.js'
/** Pending storage must never list a completed ID again. */
export { createLocalDeliveryAdapter } from './local-delivery-adapter.js'
export type { AppOutboxCleared, EpochFloor } from './log-delivery.js'
export {
  assertOpenedDeliveryEntry,
  bindOpenedDelivery,
  createOpenedAppHandler,
  normaliseOpenedAppHandler,
  type OpenedAppHandler,
  type OpenedDeliveryBinding,
  type OpenedDeliveryContext,
  OpenedDeliveryReentryError,
  openedDeliveryBinding,
  requireOpenedDeliveryContext,
  runOpenedDelivery,
} from './opened-delivery.js'
export {
  type CurrentMoveInputs,
  canMoveCurrent,
  createGroupPeer,
  type GroupPeer,
  type GroupPeerMLSParams,
  type GroupPeerParams,
  type ProtocolSurface,
  type RecoveryEvent,
  type RecoveryFailureDetails,
  type RecoveryFailureReason,
  type RecoveryTrigger,
  type StrandConfidence,
  type StrandKind,
  type StrandObservation,
} from './peer.js'
export type { PeerMailbox } from './peer-mailbox.js'
export type { DrainOutcome, GroupPeerDropAppFrameParams } from './peer-types.js'
export type { RetentionOfParams } from './protocol.js'
export {
  defineGroupProtocol,
  type GroupProcedureDefinition,
  type GroupProtocolDefinition,
  type RetainableEventProcedureDefinition,
  type Retention,
  retentionOf,
} from './protocol.js'
export {
  createDeliveryExecutor,
  createFinishChanges,
  type DeliveryAdapter,
  DeliveryAttemptStopped,
  type DeliveryCandidate,
  type DeliveryExecutor,
  DeliverySnapshotPending,
  type FinishChanges,
  type FinishResult,
  type FinishRevision,
} from './record-delivery-executor.js'
export {
  type AttemptToken,
  type CompletionProof,
  createRecordDeliveryOwner,
  type DeliveryDiscoveryEvent,
  type DeliveryEvent,
  type DeliveryFailure,
  type DeliveryPhase,
  type DeliveryRecordStatus,
  type DeliveryScope,
  type DeliverySnapshot,
  type FinishDebt,
  type ProtocolSnapshot,
  type RecordDeliveryOwner,
  type RecordState,
  type RemovalProof,
} from './record-delivery-owner.js'
export type {
  EncodeLedgerReplyParams,
  EncodeLedgerRequestParams,
  EncodeRecoveryReplyParams,
  EncodeRecoveryRequestParams,
  EncodeRecoveryVerdictParams,
} from './recovery.js'
export {
  decodeLedgerReply,
  decodeLedgerRequest,
  decodeRecoveryConfirmRequest,
  decodeRecoveryReply,
  decodeRecoveryRequest,
  decodeRecoveryVerdict,
  encodeLedgerReply,
  encodeLedgerRequest,
  encodeRecoveryConfirmRequest,
  encodeRecoveryReply,
  encodeRecoveryRequest,
  encodeRecoveryVerdict,
  type RecoveryConfirmRequest,
  type RecoveryVerdictFrame,
} from './recovery.js'
export type { CommitPrefix } from './recovery-capture.js'
export {
  type AcceptedRejoinSettlement,
  type AuthenticatedRosterAbsence,
  assignRecoverySwitchMutationID,
  type CapturedAppliedRecovery,
  type CapturedPendingRecovery,
  type CapturedRecapture,
  type CapturedRecoveryPort,
  type CapturedRejoinRecord,
  type ConfirmedRecoveryHandoff,
  copyRecoveryOrigin,
  copyRecoverySource,
  copyRecoveryTargetCapture,
  type ForkRecoveryAttempt,
  type ForkRecoveryAuthorisation,
  type ManagedRecoveryCandidate,
  type RecoveryCompletion,
  type RecoveryContinuation,
  type RecoveryContinuationPort,
  type RecoveryOrigin,
  type RecoveryReconciliation,
  type RecoverySource,
  type RecoveryTargetCapture,
  type ResyncProof,
  raiseRecoveryEpochFloor,
  type StoredRejoinRecord,
  validateCaptureHead,
} from './recovery-types.js'
export {
  bindRemovalLifecycle,
  forwardRemovalLifecycle,
  removalLifecycle,
  removalSubmission,
} from './removal.js'
export {
  createRetainedIngress,
  type RetainedIngress,
  type RetainedIngressEntry,
  retainedIngressFor,
} from './retained-ingress.js'
export { detectLeafAdmission, detectRosterChange } from './roster.js'
export {
  type QuiesceLease,
  quiesceAllowsWire,
  recordWireUse,
  requestWireUse,
  type SourceBinding,
  type SourceWireGate,
  type WireUse,
} from './source-wire.js'
export {
  APP_TOPIC_LABEL,
  COMMIT_LABEL,
  checkpointTopic,
  commitTopic,
  discoveryTopic,
  INBOX_LABEL,
  inboxTopic,
  protocolTopic,
  RENDEZVOUS_LABEL,
  rendezvousTopic,
} from './topic.js'
