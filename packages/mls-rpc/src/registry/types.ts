import type { CreateInviteResult, GroupHandle } from '@kumiai/mls'
import type {
  AdmissionContext,
  AdoptionExpected,
  AdoptionWrite,
  AppOutboxEntry,
  AppPublicationSnapshot,
  EvictionPrerequisiteResult,
  GroupCondition,
  HandlerCompletion,
  LogPosition,
  OpenedAppHandler,
  OpenedDeliveryContext,
  PreparedAppPublication,
  RecoverySource,
  ResyncProof,
  SendAdmission,
  SourceWireGate,
} from '@kumiai/rpc'

import type { HandleAccess } from '../access.js'
import type {
  DevicePackageAdapters,
  DevicePersistence,
  EpochIdentity,
  GroupBatchOptions,
  GroupKey,
  GroupRecoveryTrust,
  GroupStateRecord,
  GroupTransaction,
  OpenAppInput,
  OpenAppResult,
  PackageUse,
  PendingAppFrame,
  PendingAppFrames,
} from '../persistence-types.js'
import type { ManagedInviteParams } from './source-control-commands.js'
import type { RecoveryEnvironment } from './validation.js'

export type GroupRuntimeSnapshot = EpochIdentity & {
  condition?: GroupCondition | null
  stateVersion: number
  members: ReadonlySet<string>
  available: boolean
}
export type GroupEpochRuntime = {
  snapshot(): GroupRuntimeSnapshot | null
  onEpochChanged(listener: (value: GroupRuntimeSnapshot | null) => void): () => void
}
export type SealedApp = { ciphertext: Uint8Array; epoch: number; generation: number }
export type ReceiveInput = { ciphertext: Uint8Array; expectedAAD: Uint8Array }
export type ReceiveResult =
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
export type RegistryHandleAccess = {
  readonly keyRetention: number
  createInvite(params: ManagedInviteParams): Promise<CreateInviteResult>
  assertPublicationEntry(): void
  preparePublication(entry: AppOutboxEntry, floor: string | null): Promise<PreparedAppPublication>
  publicationSnapshot(protocol: string): Promise<AppPublicationSnapshot | null>
  receive(frames: Array<ReceiveInput>): Promise<Array<ReceiveResult>>
  seal(
    plaintext: Uint8Array,
    opts: { aad: Uint8Array; intent: 'log' | 'ephemeral' },
  ): Promise<SealedApp>
  onAdmissionChanged(listener: () => void): () => void
  onRotationRequired(listener: (identity: EpochIdentity) => void): () => void
  key: GroupKey
  runtime: GroupEpochRuntime
  epoch(): number
  stateVersion(): number
  admission(): SendAdmission
  read: HandleAccess['read']
  readControl: HandleAccess['readControl']
  openBatch(frames: Array<OpenAppInput>): Promise<Array<OpenAppResult>>
  pending: PendingAppFrames
  adopt(
    next: ManagedRecoveryCandidate,
    expected: AdoptionExpected,
    write: AdoptionWrite,
    admission?: AdmissionContext,
  ): Promise<'installed' | 'noop' | 'moved' | EvictionPrerequisiteResult>
  onRetire(hook: () => Promise<void>): () => void
}
export type LegacyRegistryRecoverySource = AdoptionExpected & {
  trust: GroupRecoveryTrust
  lifetimeRevision: number
}
export type LegacyResyncProof = {
  targetID: string
  topicID: string
  groupInfoEpoch: number
  captureHead: LogPosition | null
  position: LogPosition
  payloadDigest: string
  verdict: Uint8Array
}
export type RegistrySwitchWrite = {
  mutationID: string
  source: { rejoinID: string; authorisationID?: string }
  destination: { control: { cursor: { position: LogPosition; epoch: number } } }
}
export type ManagedRecoveryCandidate = { id: string }
export type RegistrySwitchParams = {
  source: LegacyRegistryRecoverySource | RegistryRecoverySource
  rejoinID: string
  proof: LegacyResyncProof | ResyncProof
  write: RegistrySwitchWrite
}
export type GroupHandleRegistry = {
  declareRestoredFromBackup(): Promise<void>
  sourceWire(key: GroupKey): Promise<SourceWireGate>
  effectiveNext(key: GroupKey): number | null
  switchIncarnation(
    candidate: ManagedRecoveryCandidate,
    params: RegistrySwitchParams,
  ): Promise<GroupKey>
  start(): Promise<void>
  seed(
    group: GroupHandle,
    params: { replace?: boolean; packageUse: PackageUse | null },
  ): Promise<GroupKey>
  access(groupID: string): Promise<RegistryHandleAccess>
  recoverySource(groupID: string): Promise<RegistryRecoverySource>
  delete(key: GroupKey): Promise<void>
  prepareStoredOpened(key: GroupKey): Promise<{ remaining: number }>
  drainOpened(key: GroupKey): Promise<void>
  dispose(): Promise<void>
}
export type ReadableGroupState = GroupStateRecord & { deleted: false; state: Uint8Array }

export type RetirementAttempt = {
  generation: number
  prepare(): Promise<{ remaining: number }>
  cleanup(): void
  close(transition: string): void
  drain(options?: { opened?: boolean; hooks?: boolean }): Promise<void>
  settle(outcome: 'committed' | 'rolled-back'): void
}

export type OpenedAppHandlerResolver<TTx extends GroupTransaction> = (params: {
  key: GroupKey
  completion: HandlerCompletion<TTx>
  openedDeliveryContext: OpenedDeliveryContext
}) => OpenedAppHandler<TTx>

export type RegistryOpenedHandlerOptions<TTx extends GroupTransaction> =
  | { openedHandler: OpenedAppHandlerResolver<TTx>; deliverOpened?: never }
  | { openedHandler?: never; deliverOpened?: (record: PendingAppFrame) => Promise<void> }

/** Providers must register entry capability and a shared coordinator token for every root wrapper.
 * Copied wrappers are unregistered; one live registry owns the shared token. */
export type GroupHandleRegistryParams<TTx extends GroupTransaction> = {
  persistence: DevicePersistence<TTx>
  providerID: string
  packages: DevicePackageAdapters
  batch?: GroupBatchOptions
  /** Required when either dispatcher is configured; shared by every peer and drain. */
  openedDeliveryContext?: OpenedDeliveryContext
  recovery: RecoveryEnvironment
} & RegistryOpenedHandlerOptions<TTx>

export type RegistryRecoverySource = RecoverySource<GroupRecoveryTrust>
export type { ResyncProof } from '@kumiai/rpc'
