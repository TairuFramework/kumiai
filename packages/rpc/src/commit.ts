import type { SignedEvent } from '@kokuin/controller'
import type { SignedHubStatement } from '@kumiai/hub-chain'
import { HubErrors } from '@kumiai/hub-protocol'
import type { HubPublishTransition } from '@kumiai/hub-tunnel'
import { CodedError } from '@sozai/error'

import { PeerErrors } from './error-registry.js'

export type CommitKind = 'ledger' | 'invite' | 'remove' | 'renew'

export type PendingCommit = {
  replay?: boolean
  controllerChains?: Array<Array<SignedEvent>>
  commit: Uint8Array
  tokens: Array<string>
  bodies: Array<string>
  kind: CommitKind
  journal: Uint8Array
  hubWitness: { needsController: boolean } | null
  signRotation?: (transcript: RotationTranscript) => Promise<SignedRotation>
  onDiscarded: () => void
  onAccepted: () => Promise<void>
}

export type JournalEntry = {
  replay?: boolean
  controllerChains?: Array<Array<SignedEvent>>
  publishID: string
  expectedHead: string | null
  transition?: HubPublishTransition
  epoch: number
  holdsLogSends?: true
  acceptedAs?: string
  refused?: true
  commit: Uint8Array
  tokens: Array<string>
  bodies: Array<string>
  kind: CommitKind
  journal: Uint8Array
}

export type CommitJournalMarkAcceptedParams = {
  publishID: string
  sequenceID: string
}

export type CommitJournalAcceptRefusedParams = CommitJournalMarkAcceptedParams

export type CommitJournalOutcome = 'installed' | 'rebuilding' | 'lost' | 'recovered' | 'refused'

export type CommitJournalClearParams = {
  publishID: string
  outcome: CommitJournalOutcome
}

export type CommitJournalStore = {
  put(entry: JournalEntry): Promise<void>
  markAccepted(params: CommitJournalMarkAcceptedParams): Promise<void>
  get(): Promise<JournalEntry | null>
  clear(params: CommitJournalClearParams): Promise<void>
  listRefused(): Promise<Array<JournalEntry>>
  acceptRefused(params: CommitJournalAcceptRefusedParams): Promise<void>
  forgetRefused(): Promise<void>
}

export type CommitReadmission = 'admitted' | 'refused'

export type CommitJournalReadmitParams = { publishID: string }

export type CommitJournal = Omit<CommitJournalStore, 'forgetRefused'> & {
  readmit(params: CommitJournalReadmitParams): Promise<CommitReadmission>
}

export type LostCommit =
  | { kind: 'ledger'; tokens: Array<string>; journal: Uint8Array; refused?: never }
  | { kind: 'invite' | 'remove' | 'renew'; journal: Uint8Array; refused?: never }
  | { kind: CommitKind; journal: Uint8Array; refused: true }

export type LaneResult = { lost?: LostCommit; reenact?: Array<string> }

export class CommitDeadlineError extends CodedError {
  override name = 'CommitDeadlineError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('COMMIT_DEADLINE', { ...options, message }))
  }
}

export class JournalEpochError extends Error {
  override name = 'JournalEpochError'
}

export class RecoveryRequiredError extends CodedError {
  override name = 'RecoveryRequiredError'
  constructor(message = '', options?: ErrorOptions) {
    super(PeerErrors.params('RECOVERY_REQUIRED', { ...options, message }))
  }
}

export function isHeadMismatch(error: unknown): boolean {
  return HubErrors.isDirect(error, 'HEAD_MISMATCH')
}

export type RotationTranscript = {
  chainID: Uint8Array
  committerDID: string
  commitTopic: string
  expectedHead: string | null
  publishID: string
}
export type SignedRotation = {
  handover: SignedHubStatement | null
  epoch: number
  parent: Uint8Array
  child: Uint8Array
  childKey: Uint8Array
  signed: SignedHubStatement
}
