import type { AdoptionCoordinator } from './adoption-types.js'
import type { Anchor, AnchorSlot } from './anchor.js'
import type { AnchoredCommitLane } from './anchored-commit.js'
import type { AnchoredLifecycle } from './anchored-lifecycle.js'
import type { AnchoredRecoveryFlow } from './anchored-recovery-flow.js'
import type { AnchoredCommitWalker } from './anchored-walk.js'
import type { AppOutboxAcceptance } from './app-outbox.js'
import type { LostCommit } from './commit.js'
import type { PendingRecovery } from './crypto.js'
import type { LogPosition } from './cursor.js'
import type { HubGroupIdentity } from './hub-activation.js'
import type { HubProofManager } from './hub-proof.js'
import type { EpochFloor, LogDelivery } from './log-delivery.js'
import type { InstalledNodeWatcher } from './node-status.js'
import type { RecoveryTrigger } from './peer-types.js'
import type { ConfirmationOutcome } from './recovery-confirmation.js'
import type { RecoveryConsistencyError } from './recovery-publication.js'
import type { OpenRecoveryRecord, RecoveryRecordError } from './recovery-record.js'
import type { TopicBindings } from './topic-bindings.js'

export type RecoveryCandidate = {
  record: OpenRecoveryRecord
  pending: PendingRecovery
  groupID: string
  inFlight: Array<string>
  epochBeforeRejoin: number
  headBeforeRejoin: LogPosition | null
  requestKeyExpiresAt: number
  discard: () => void
}

export type PeerState = {
  hubIdentity: HubGroupIdentity | null
  proofs: HubProofManager | undefined
  bindings: TopicBindings | undefined
  lifecycle: AnchoredLifecycle | undefined
  anchoredCommit: AnchoredCommitLane | undefined
  walker: AnchoredCommitWalker | undefined
  refreshCommitReplay: (() => Promise<void>) | undefined
  recoveryFlow: AnchoredRecoveryFlow | undefined
  recoveryFlowRunning: boolean
  recoveryResumed: boolean
  recoveryFreshRequested: boolean
  recoveryConfirmation: ConfirmationOutcome | undefined
  recoveryRequestKey: { requestID: string; expiresAt: number } | undefined
  coordinator: AdoptionCoordinator | undefined
  watcher: InstalledNodeWatcher | undefined
  handleGeneration: object
  anchor: Anchor
  sealBarrier: Promise<void> | undefined
  releaseSealBarrier: (() => void) | undefined
  anchorPending: NonNullable<AnchorSlot['pending']> | undefined
  anchorRecoveryPending: boolean
  anchorReadOwed: boolean
  sealError: Error | undefined
  capturedAdvance: string | undefined
  appPullNeeded: boolean
  appPullBackoff: number
  ledgerRetryBackoff: number
  appOutboxAcceptance: AppOutboxAcceptance | undefined
  logDelivery: LogDelivery | undefined
  floor: EpochFloor
  locallyRemoved: boolean
  disposed: boolean
  commitUnsubscribe: (() => void) | undefined
  rendezvousUnsubscribe: (() => void) | undefined
  commitTopicID: string | undefined
  rendezvousTopicID: string | undefined
  reconciledHead: LogPosition | null
  commitLogHead: LogPosition | null
  healRequested: boolean
  activeRecovery: Promise<{ advanced: boolean }> | null
  recoverySession: string | undefined
  pendingRecovery: RecoveryCandidate | null
  openRecoveryRecord: OpenRecoveryRecord | null
  unresolvedRecoveryPublication: boolean
  pendingRecoveryClear: string | null
  retryRecoveryAdoption: (() => Promise<void>) | null
  recordBlock: RecoveryRecordError | null
  intentBlock: RecoveryRecordError | null
  consistencyBlock: RecoveryConsistencyError | null
  recoveryGeneration: number
  bootstrapHealRequested: boolean
  stranded: boolean
  commitsUnproven: boolean
  lostCommit: LostCommit | undefined
  inFlightEntries: Array<string> | null
  awaitingBootstrap: {
    publishID?: string
    attemptID: string
    trigger: RecoveryTrigger
    entries: Array<string>
  } | null
  rejoinRuntimeNeedsBuild: boolean
  journalReplayed: boolean
}

export function createPeerState(params: { epoch: number }): PeerState {
  return {
    hubIdentity: null,
    proofs: undefined,
    bindings: undefined,
    lifecycle: undefined,
    anchoredCommit: undefined,
    walker: undefined,
    refreshCommitReplay: undefined,
    recoveryFlow: undefined,
    recoveryFlowRunning: false,
    recoveryResumed: false,
    recoveryFreshRequested: false,
    recoveryConfirmation: undefined,
    recoveryRequestKey: undefined,
    coordinator: undefined,
    watcher: undefined,
    handleGeneration: {},
    anchor: {
      secret: new Uint8Array(),
      epoch: params.epoch,
    },
    sealBarrier: undefined,
    releaseSealBarrier: undefined,
    anchorPending: undefined,
    anchorRecoveryPending: false,
    anchorReadOwed: false,
    sealError: undefined,
    capturedAdvance: undefined,
    appPullNeeded: false,
    appPullBackoff: 1000,
    ledgerRetryBackoff: 1000,
    appOutboxAcceptance: undefined,
    logDelivery: undefined,
    floor: { epoch: params.epoch, position: null, covered: true },
    locallyRemoved: false,
    disposed: false,
    commitUnsubscribe: undefined,
    rendezvousUnsubscribe: undefined,
    commitTopicID: undefined,
    rendezvousTopicID: undefined,
    reconciledHead: null,
    commitLogHead: null,
    healRequested: false,
    activeRecovery: null,
    recoverySession: undefined,
    pendingRecovery: null,
    openRecoveryRecord: null,
    unresolvedRecoveryPublication: true,
    pendingRecoveryClear: null,
    retryRecoveryAdoption: null,
    recordBlock: null,
    intentBlock: null,
    consistencyBlock: null,
    recoveryGeneration: 0,
    bootstrapHealRequested: false,
    stranded: false,
    commitsUnproven: false,
    lostCommit: undefined,
    inFlightEntries: null,
    awaitingBootstrap: null,
    rejoinRuntimeNeedsBuild: false,
    journalReplayed: false,
  }
}
