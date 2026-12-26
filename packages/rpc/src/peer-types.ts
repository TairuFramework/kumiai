import type { Client } from '@enkaku/client'
import type {
  DataOf,
  EventProcedureDefinition,
  ProtocolDefinition,
  RequestProcedureDefinition,
  ReturnOf,
} from '@enkaku/protocol'
import type { SignedEvent } from '@kokuin/controller'
import type {
  GatheredReply,
  GatherOptions,
  RequestOptions,
  SuppressConfig,
} from '@kumiai/broadcast'
import type { LogHub } from '@kumiai/hub-tunnel'
import type { Runtime } from '@sozai/runtime'

import type {
  AdoptionObligations,
  AdoptionResult,
  AdoptionTrigger,
  ControllerSigner,
  OnSecurityNotice,
} from './adoption-types.js'
import type { AnchorStore } from './anchor.js'
import type { AppCursorStore, AppWindowPruned } from './app-cursor.js'
import type { AppDeliveryResumed, AppDeliveryStalled } from './app-lane.js'
import type { AppOutbox } from './app-outbox.js'
import type { CommitJournal, LaneResult, PendingCommit } from './commit.js'
import type {
  GroupCrypto,
  GroupMLS,
  OpenedRecoveryVerdict,
  RecoveryRefusalReason,
} from './crypto.js'
import type { GroupProcedureHandlers } from './handlers.js'
import type { ReceiveLaneEnded, SubscribeFailure } from './hub-mux.js'
import type { AppOutboxCleared } from './log-delivery.js'
import type { GroupProtocolDefinition } from './protocol.js'
import type { RecoveryJournal } from './recovery-journal.js'
import type { RegistrationStore } from './registration.js'

export const DEFAULT_RECOVERY_TIMEOUT_MS = 5000
export const DEFAULT_RECOVERY_JITTER_MS = 250

export const DEFAULT_RECOVERY_DEADLINE_MS = 30_000

export const DEFAULT_COMMIT_LOG_RETENTION_SECONDS = 28 * 24 * 60 * 60

export const DEFAULT_APP_LOG_RETENTION_SECONDS = DEFAULT_COMMIT_LOG_RETENTION_SECONDS

export const DEFAULT_COMMIT_DEADLINE_MS = 30_000

export type GroupPeerMLSParams = {
  mls: GroupMLS
  registrationStore?: RegistrationStore
  adoptionObligations?: AdoptionObligations
  controllerSigner?: ControllerSigner
  onSecurityNotice?: OnSecurityNotice
  onError?: (params: { error: unknown; trigger: AdoptionTrigger }) => void
  onActivated?: (params: { epoch: number }) => void
  appOutbox: AppOutbox
  appOutboxLimit: number
  onAppOutboxCleared?: (event: AppOutboxCleared) => void | Promise<void>
  journal: CommitJournal
  recoveryJournal: RecoveryJournal
  anchorStore: AnchorStore
  appCursorStore: AppCursorStore
  adoptJournalled: (journal: Uint8Array) => Promise<void>
  isLogClosed?: () => boolean
}

export type StrandKind =
  'own-unmerged' | 'fork-losing' | 'ahead' | 'unknown-version' | 'retention-gap'
export type StrandConfidence = 'authenticated' | 'observed' | 'claimed'
export type StrandObservation = {
  groupID: string
  position: string
  commitDigest: string | null
  localEpoch: number
  claimedEpoch: number | null
  kind: StrandKind
  confidence: StrandConfidence
}

export type RecoveryTrigger = 'automatic' | 'consumer'
export type RecoveryFailureReason =
  | 'no-responder'
  | 'renewal-required'
  | 'refused'
  | 'unconfirmed'
  | 'bootstrap-failed'
  | 'deadline'
  | 'log-closed'
  | 'disposed'
  | 'error'

type RecoveryEventBase = { groupID: string; attemptID: string; trigger: RecoveryTrigger }

export type RecoveryEvent =
  | (RecoveryEventBase & { phase: 'started' })
  | (RecoveryEventBase & { phase: 'succeeded' })
  | (RecoveryEventBase &
      RecoveryFailureDetails & {
        phase: 'failed'
        reason: RecoveryFailureReason
        error?: unknown
      })
  | (RecoveryEventBase & { phase: 'bootstrapped' })

export type RecoveryFailureDetails = {
  refusal?: RecoveryRefusalReason
  responder?: string
  advisory?: Array<OpenedRecoveryVerdict>
}

export type GroupPeerParams<Protocols extends Record<string, GroupProtocolDefinition>> = {
  hub: LogHub
  logSource: string
  hubStoreID?: string
  crypto: GroupCrypto
  localDID: string
  protocols: Protocols
  handlers: { [K in keyof Protocols]: GroupProcedureHandlers<Protocols[K]> }
  suppress?: SuppressConfig
  runtime?: Runtime
  recovery?: { timeoutMs?: number; getDelayMs?: () => number; deadlineMs?: number }
  commitLogRetentionSeconds?: number
  appLogRetentionSeconds?: number
  commitDeadlineMs?: number
  onAppWindowPruned?: (event: AppWindowPruned) => void | Promise<void>
  onStrand?: (observation: StrandObservation) => void | Promise<void>
  onRecovery?: (event: RecoveryEvent) => void | Promise<void>
  onAppDeliveryStalled?: (event: AppDeliveryStalled) => void | Promise<void>
  onAppDeliveryResumed?: (event: AppDeliveryResumed) => void | Promise<void>
  onSubscribeFailed?: (failure: SubscribeFailure) => void
  onReceiveEnded?: (ended: ReceiveLaneEnded) => void
} & (
  | GroupPeerMLSParams
  | {
      mls?: undefined
      appOutbox?: undefined
      appOutboxLimit?: undefined
      journal?: undefined
      recoveryJournal?: undefined
      adoptJournalled?: undefined
      isLogClosed?: undefined
      anchorStore?: undefined
      appCursorStore?: AppCursorStore
    }
)

type FilterNever<T> = { [K in keyof T as T[K] extends never ? never : K]: T[K] }

type GroupEventDefs<Protocol extends GroupProtocolDefinition> = FilterNever<{
  [P in keyof Protocol & string]: Protocol[P] extends EventProcedureDefinition
    ? { Data: DataOf<Protocol[P]['data']> }
    : never
}>
type GroupRequestDefs<Protocol extends GroupProtocolDefinition> = FilterNever<{
  [P in keyof Protocol & string]: Protocol[P] extends RequestProcedureDefinition
    ? { Param: DataOf<Protocol[P]['param']>; Result: ReturnOf<Protocol[P]['result']> }
    : never
}>

export type ProtocolSurface<Protocol extends GroupProtocolDefinition> = ProtocolSurfaceOf<Protocol>

type ProtocolSurfaceOf<
  Protocol extends GroupProtocolDefinition,
  Events extends GroupEventDefs<Protocol> = GroupEventDefs<Protocol>,
  Requests extends GroupRequestDefs<Protocol> = GroupRequestDefs<Protocol>,
> = {
  dispatch: <P extends keyof Events & string, T extends Events[P] = Events[P]>(
    prc: P,
    ...args: T['Data'] extends never ? [config?: { data?: never }] : [config: { data: T['Data'] }]
  ) => Promise<void>
  request: <P extends keyof Requests & string, T extends Requests[P] = Requests[P]>(
    prc: P,
    ...args: T['Param'] extends never
      ? [config?: { param?: never } & RequestOptions]
      : [config: { param: T['Param'] } & RequestOptions]
  ) => Promise<T['Result']>
  gather: <P extends keyof Requests & string, T extends Requests[P] = Requests[P]>(
    prc: P,
    ...args: T['Param'] extends never
      ? [config?: { param?: never } & GatherOptions<T['Result']>]
      : [config: { param: T['Param'] } & GatherOptions<T['Result']>]
  ) => Promise<Array<GatheredReply<T['Result']>>>
  to: (memberDID: string) => Promise<Client<Protocol>>
}

export type InternalSurface = {
  dispatch: (prc: string, config?: { data?: Record<string, unknown> }) => Promise<void>
  request: (
    prc: string,
    config?: { param?: unknown } & RequestOptions,
    signal?: AbortSignal,
  ) => Promise<unknown>
  gather: (
    prc: string,
    config?: { param?: unknown } & GatherOptions,
    signal?: AbortSignal,
  ) => Promise<Array<GatheredReply>>
  to: (memberDID: string) => Promise<Client<ProtocolDefinition>>
}

export type GroupPeerDropAppFrameParams = {
  topicID: string
  position: string
}

export type GroupPeerCommitParams = {
  controllerChains?: Array<Array<SignedEvent>>
  build: () => Promise<PendingCommit | null>
  holdLogSends?: true
}

export type CommitCatchUp = 'current' | 'stranded' | 'closed'

export type GroupPeerLeaveLogParams = {
  read: boolean
}

export type GroupPeerAdoptionMethods = {
  reconcileAdoptions(): Promise<AdoptionResult>
  isActivated(): boolean
}

export type GroupPeer<Protocols extends Record<string, GroupProtocolDefinition>> =
  GroupPeerAdoptionMethods & {
    protocol: <TProtocolName extends keyof Protocols>(
      name: TProtocolName,
    ) => ProtocolSurface<Protocols[TProtocolName]>
    dropAppFrame: (params: GroupPeerDropAppFrameParams) => Promise<void>
    retryAppDelivery: (topicID?: string) => Promise<void>
    commit: (params: GroupPeerCommitParams) => Promise<LaneResult>
    replay: () => Promise<LaneResult>
    catchUpCommits: () => Promise<CommitCatchUp>
    leaveLog: (params: GroupPeerLeaveLogParams) => Promise<LaneResult>
    recover: () => Promise<{ advanced: boolean; reenact: Array<string> }>
    releaseReenact: (tokens: Array<string>) => Promise<void>
    resync: () => Promise<void>
    anchorEpoch: () => number
    reauthorize: () => void
    dispose: () => Promise<void>
    drained: () => Promise<void>
  }
