import type { SignedEvent } from '@kokuin/controller'
import type { SignedHubStatement } from '@kumiai/hub-chain'
import { HubChainErrors } from '@kumiai/hub-chain'
import { CodedError } from '@sozai/error'

import type { RotationTranscript, SignedRotation } from './commit.js'
import { PeerErrors } from './error-registry.js'

export type GroupCryptoExportSecretParams = {
  label: string
  length?: number
}

export type GroupCryptoWrapParams = {
  bytes: Uint8Array
  aad?: Uint8Array
}

export type GroupCryptoUnwrapParams = {
  bytes: Uint8Array
  expectedAAD?: Uint8Array
  frame?: AppFrameRef
}

export type GroupCrypto = {
  hubAnchor(): Promise<HubAnchorKeys | null>
  hubEpochKey(): Promise<HubEpochKey>
  signHubProof(params: GroupCryptoSignHubProofParams): Promise<HubEpochSignature>
  signHubDelegation(params: GroupCryptoSignHubDelegationParams): Promise<HubEpochSignature>
  epoch(): number
  exportSecret(
    params: GroupCryptoExportSecretParams,
  ): ExportSecretResult | Promise<ExportSecretResult>
  wrap(params: GroupCryptoWrapParams): Uint8Array | Promise<Uint8Array>
  unwrap(params: GroupCryptoUnwrapParams): GroupUnwrapResult | Promise<GroupUnwrapResult>
  frameAAD(bytes: Uint8Array): Uint8Array | null
  pending?: PendingAppFrames
  frameEpoch(bytes: Uint8Array): number | null
  sealEntries(bytes: Uint8Array): SealEntriesResult | Promise<SealEntriesResult>
  openEntries(sealed: Uint8Array): Uint8Array | Promise<Uint8Array>
}

export type AppFrameRef = {
  id: string
  topicID: string
  protocol: string
  segment: number
  position: string
}

export type ExportSecretResult = { secret: Uint8Array; epoch: number }
export type SealEntriesResult = { sealed: Uint8Array; epoch: number }
export type RecoveryRefusalReason =
  'binding' | 'lapse' | 'floor' | 'policy' | 'invalid' | 'transition'
export type RecoveryVerdict = {
  groupID: string
  requestID: string
  position: string
  commitDigest: string
} & (
  | { verdict: 'confirmed'; epoch: number; tag: string }
  | { verdict: 'superseded' }
  | { verdict: 'refused'; reason: RecoveryRefusalReason }
)
export type OpenedRecoveryVerdict = { signer: string; verdict: RecoveryVerdict }
export type ProcessCommitResult = {
  controllerChains?: Array<Array<SignedEvent>>
  advanced: boolean
  epochBefore: number
  epochAfter: number
  refusal?: RecoveryRefusalReason
}

export type FrameEpochErrorParams = {
  frameEpoch: number
  handleEpoch: number
}

export class FrameEpochError extends CodedError {
  #frameEpoch: number
  #handleEpoch: number

  constructor({ frameEpoch, handleEpoch }: FrameEpochErrorParams, options?: ErrorOptions) {
    super(
      PeerErrors.params('FRAME_EPOCH_MISMATCH', {
        ...options,
        message: `frame epoch ${frameEpoch} differs from handle epoch ${handleEpoch}`,
      }),
    )
    this.name = 'FrameEpochError'
    this.#frameEpoch = frameEpoch
    this.#handleEpoch = handleEpoch
  }

  get frameEpoch(): number {
    return this.#frameEpoch
  }

  get handleEpoch(): number {
    return this.#handleEpoch
  }
}

export type PendingAppFrame = {
  frame: AppFrameRef
  payload: Uint8Array
  senderDID: string
}

export type PendingAppFrames = {
  list(): Promise<Array<PendingAppFrame>>
  complete(id: string): Promise<void>
}

export class AppFrameStorageError extends CodedError {
  constructor(message: string, options?: ErrorOptions) {
    super(PeerErrors.params('APP_FRAME_STORAGE_FAILED', { ...options, message }))
    this.name = 'AppFrameStorageError'
  }
}

export function isFrameAhead(error: unknown): error is FrameEpochError {
  if (!PeerErrors.isDirect(error, 'FRAME_EPOCH_MISMATCH')) return false
  const { frameEpoch, handleEpoch } = error as FrameEpochError
  return (
    typeof frameEpoch === 'number' && typeof handleEpoch === 'number' && frameEpoch > handleEpoch
  )
}

export function isAppFrameStorageError(error: unknown): error is AppFrameStorageError {
  return PeerErrors.isDirect(error, 'APP_FRAME_STORAGE_FAILED')
}

export function sortPendingAppFrames(records: Array<PendingAppFrame>): Array<PendingAppFrame> {
  return [...records].sort((a, b) => {
    if (a.frame.segment !== b.frame.segment) return a.frame.segment - b.frame.segment
    const aPos = a.frame.position
    const bPos = b.frame.position
    if (/^\d+$/.test(aPos) && /^\d+$/.test(bPos)) {
      const difference = BigInt(aPos) - BigInt(bPos)
      return difference < 0n ? -1 : difference > 0n ? 1 : 0
    }
    return aPos < bPos ? -1 : aPos > bPos ? 1 : 0
  })
}

export type GroupUnwrapResult = {
  payload: Uint8Array
  senderDID: string
  epoch: number
}

export type RosterEntry = {
  did: string
  leafIndex: number
  longForm: string
  admission?: string
}

export type CommitHeader = {
  epoch: number
  committerDID?: string
  external?: boolean
}

export type CommitContext = {
  resolveControllerChains?: () => Promise<Array<Array<SignedEvent>>>
  senderDID?: string
  resolveLedgerEntries?: (ids: Array<string>) => Promise<Array<string>>
  resolveCarriedTokens?: () => Promise<Array<string>>
}

export type PendingRecoveryConfirmationKeyParams = {
  position: string
  commitDigest: string
}

export type PendingRecoveryDelegation = {
  chainID: Uint8Array
  parent: Uint8Array
  child: Uint8Array
  childKey: Uint8Array
  delegation: Uint8Array
  notAfter: number
}

export type PendingRecovery = {
  delegated: PendingRecoveryDelegation | null
  signRotation(transcript: RotationTranscript): Promise<SignedRotation>
  onDiscarded(): void
  epoch: number
  markBindingUnusable(): void
  confirmationKey(params: PendingRecoveryConfirmationKeyParams): Promise<Uint8Array>
  judgeVerdict(opened: OpenedRecoveryVerdict): Promise<'authoritative' | 'advisory'>
  commit: Uint8Array
  onAccepted: () => Promise<void>
}

export type AppliedRecovery = PendingRecovery | { renewalRequired: true } | null

export type SendAdmission =
  { epoch: number; admissible: true } | { epoch: number; admissible: false; reason: 'lapsed' }

export type VerifiedRecoveryRequest = {
  asksEveryone?: true
  groupID: string
  requestID: string
  requesterDID: string
}

export type RecoveryConfirmationKey = { epoch: number; key: Uint8Array }

export type GroupMLSConfirmationKeyParams = {
  position: string
  commitDigest: string
}

export type GroupMLSSealRecoveryVerdictParams = {
  request: Uint8Array
  verdict: RecoveryVerdict
}

export type GroupMLSOpenRecoveryVerdictParams = {
  sealed: Uint8Array
  requestID: string
}

export type CommitTransition = {
  topicID: string
  rotation: Uint8Array
  handover: Uint8Array | null
  delegation: Uint8Array | null
}

export type GroupMLSProcessCommitParams = {
  commit: Uint8Array
  context: CommitContext
  transition?: CommitTransition
}

export type GroupMLSCreateRecoveryRequestParams = {
  asksEveryone?: true
  purpose: 'rejoin' | 'ledger'
  requestID: string
  deadlineMs?: number
}

export type GroupMLSApplyRecoveryParams = {
  sealed: Uint8Array
  requestID: string
}

export type GroupMLSOpenSealedLedgerParams = {
  sealed: Uint8Array
  requestID: string
}

export type HubAnchorKeys = {
  genesisKey: Uint8Array
  initialControllerKey: Uint8Array | null
}

export type HubController = {
  key: Uint8Array
  index: number
  history: Array<Uint8Array>
}

export type RecoveryInstallState =
  | { kind: 'absent'; isCertain: boolean }
  | { kind: 'overtaken' }
  | { kind: 'current'; exported: ExportSecretResult }

export type GroupMLSRecoveryInstallStateParams = {
  commitDigest: string
  epoch: number
  label: string
}

export type GroupMLS = {
  recoveryInstallState(params: GroupMLSRecoveryInstallStateParams): Promise<RecoveryInstallState>
  hubController(): Promise<HubController | null>
  hubAnchor(): Promise<HubAnchorKeys | null>
  verifyRecoveryRequest(request: Uint8Array): Promise<VerifiedRecoveryRequest | null>
  confirmationKey(params: GroupMLSConfirmationKeyParams): Promise<RecoveryConfirmationKey>
  sealRecoveryVerdict(params: GroupMLSSealRecoveryVerdictParams): Promise<Uint8Array>
  openRecoveryVerdict(
    params: GroupMLSOpenRecoveryVerdictParams,
  ): Promise<OpenedRecoveryVerdict | null>
  sendAdmission(): SendAdmission
  readEpoch(): Promise<number>
  prepareCommitBuild?(): Promise<void>
  commitBuildFramed?(): Promise<void>
  rosterEntries(): Promise<Array<RosterEntry>>
  readCommitHeader(commit: Uint8Array): Promise<CommitHeader | null>
  processCommit(params: GroupMLSProcessCommitParams): Promise<ProcessCommitResult>
  prepareRecovery(): Promise<'ready' | 'renewal-required'>
  trustedResponders?(): Promise<Array<string> | null>
  discardRecoveryRequest(requestID: string): void
  createRecoveryRequest(params: GroupMLSCreateRecoveryRequestParams): Promise<Uint8Array>
  sealGroupInfo(request: Uint8Array): Promise<Uint8Array>
  applyRecovery(params: GroupMLSApplyRecoveryParams): Promise<AppliedRecovery>
  isLedgerComplete(): Promise<boolean>
  getLedger(): Promise<Array<string>>
  sealLedger(request: Uint8Array): Promise<Uint8Array>
  openSealedLedger(params: GroupMLSOpenSealedLedgerParams): Promise<Array<string> | null>
  bootstrapLedger(tokens: Array<string>): Promise<void>
  exportRecoverySecret(): Uint8Array | Promise<Uint8Array>
}

export function isMissingLedgerEntries(error: unknown): boolean {
  return HubChainErrors.isDirect(error, 'LEDGER_ENTRIES_MISSING')
}

export function isRecoveryCandidateRefused(error: unknown): boolean {
  return HubChainErrors.isDirect(error, 'RECOVERY_CANDIDATE_REFUSED')
}

export type HubEpochKey = { epoch: number; publicKey: Uint8Array }
export type HubEpochSignature = { epoch: number; node: Uint8Array; signed: SignedHubStatement }
export type GroupCryptoSignHubProofParams = {
  audience: string
  requesterDID: string
  chainID: Uint8Array
  issuedAt: number
}
export type GroupCryptoSignHubDelegationParams = {
  chainID: Uint8Array
  delegateKey: Uint8Array
  requesterDID: string
  notAfter: number
  nonce: Uint8Array
}
