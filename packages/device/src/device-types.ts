import type { ClientTransportOf, ProtocolDefinition } from '@enkaku/protocol'
import type { CryptoProvider } from '@kokuin/crypto'
import type { MultiKeyIdentity } from '@kokuin/token'
import type { AuthenticatedHubParams, HubLikeEvent } from '@kumiai/hub-client'
import type {
  CommitInviteResult,
  CommitLedgerEntriesResult,
  ControllerBinding,
  ControllerHeadRef,
  CreateGroupParams,
  GroupAnchor,
  GroupHandle,
  RemovalEvidence,
  RemoveMemberParams,
} from '@kumiai/mls'
import type { RecoveryBinding, RecoveryPolicy } from '@kumiai/mls-rpc'
import type {
  AppDeliveryStalled,
  ControllerSigner,
  GroupProcedureHandlers,
  GroupProtocolDefinition,
  PendingCommit,
  ProtocolSurface,
} from '@kumiai/rpc'
import type { JSONValue } from '@sozai/json'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

import type { CommitHooks } from './commit-journal.js'
import type { RegistryDeviceHooks, StateChange } from './group-registry.js'
import type { HubRegistry } from './hub-registry.js'
import type { HubAddresses } from './hub-url.js'
import type { PresenceProfile } from './records.js'
import type { GroupSnapshot } from './snapshot.js'
import type { DeviceStorage } from './storage.js'
import type { OpenTunnelRequest, TunnelDefinitions } from './tunnel-types.js'

type ControllerLog = NonNullable<CreateGroupParams['controllerLog']>

export type DeviceProtocols = Record<string, GroupProtocolDefinition>
export type GroupServiceSelection<Protocols extends DeviceProtocols> = {
  protocols?: Array<keyof Protocols>
  tunnels?: Array<string>
}
export type ServicesFor<Protocols extends DeviceProtocols> = (group: {
  groupID: string
  anchor: GroupAnchor
}) => GroupServiceSelection<Protocols>
export type DeviceHandlerMap<Protocols extends DeviceProtocols> = {
  [Name in keyof Protocols]: GroupProcedureHandlers<Protocols[Name]>
}
export type DeviceHandlers<Protocols extends DeviceProtocols> = (params: {
  group: DeviceGroup<Protocols>
  signal: AbortSignal
}) => DeviceHandlerMap<Protocols>
export type DeviceHooks<TScope> = RegistryDeviceHooks<TScope> &
  CommitHooks<TScope> & {
    forgotten?(tx: TScope, groupID: string, last?: GroupSnapshot): Promise<void>
  }
export type CreateDeviceParams<TScope, Protocols extends DeviceProtocols> = {
  presence?: PresenceProfile
  hubs?: HubRegistry
  requestTimeoutMs?: number
  addresses?: HubAddresses
  createHubTransport?: (params: {
    dialURL: string
    signal: AbortSignal
  }) => ReturnType<AuthenticatedHubParams['createTransport']>
  controllers?: RecoveryPolicy<TScope> & { renew?: RecoveryBinding }
  controllerSigner?: ControllerSigner
  identity: MultiKeyIdentity
  storage: DeviceStorage<TScope>
  runtime: Runtime
  crypto?: CryptoProvider
  protocols: Protocols
  servicesFor?: ServicesFor<Protocols>
  handlers: DeviceHandlers<Protocols>
  tunnels?: TunnelDefinitions<Protocols>
  hooks?: DeviceHooks<TScope>
  logger?: Logger
}
export type DeviceGroupController = {
  binding: ControllerBinding
  log: ControllerLog
  capabilityTokens?: Array<string>
  leafLifetime?: number
  trustedGrantLifetime?: number
  directGrantsOnly?: boolean
}
export type CreateDeviceGroupParams = (
  | { hub: string; anchored?: boolean; creatorManaged?: never; controller?: never }
  | { hub: string; anchored: false; creatorManaged?: true; controller?: never }
  | { hub?: never; anchored?: false; creatorManaged?: true; controller?: never }
  | { hub?: string; anchored: false; creatorManaged?: never; controller: DeviceGroupController }
  | { hub?: never; anchored?: false; creatorManaged?: never; controller: DeviceGroupController }
) & {
  groupID?: string
  ledgerEntries?: (snapshot: GroupSnapshot) => Promise<Array<string>>
  appData?: Uint8Array
  anchorApp?: JSONValue
}
export type DeviceControllerChains = NonNullable<PendingCommit['controllerChains']>
export type PrepareJoinParams = {
  controller?: {
    binding: ControllerBinding
    capabilityTokens?: Array<string>
    controllerLog?: ControllerLog
  }
}
export type RenewBindingParams = {
  binding: ControllerBinding
  capabilityTokens?: Array<string>
  controllerLog?: ControllerLog
}
export type InviteParams = {
  controllerLog?: ControllerLog
  controllerChains?: DeviceControllerChains
  permission?: 'admin' | 'member'
  ledgerEntries?: Array<string>
  appData?: Uint8Array
}
export type InviteDetails = {
  controller?: string
  groupID: string
  inviter: string
  anchored: boolean
  hubURL: string
  appData?: Uint8Array
}
export type RemoveParams = {
  permanent?: true
  controllerChains?: DeviceControllerChains
  ledgerEntries?: Array<string>
  appData?: Uint8Array
  hubHandover?: RemoveMemberParams['hubHandover']
}
export type DeviceRemovalRequest = {
  deny: Array<string>
  remove: Array<{ did: string; add: string }>
  alsoRemove: Array<string>
}
export type DeviceResetRequest = { generation: number; head: ControllerHeadRef }
export type ApplyResetParams = { log: ControllerLog }
export type RevokeParams = {
  log: ControllerLog
  deny?: Array<string>
  remove?: Array<{ did: string; add: string }>
  survivors?: Array<string>
  alsoRemove?: Array<string>
  evidence?: Array<RemovalEvidence>
}
export type PublishLogParams = { log: ControllerLog }
export type AttestTimeParams = { ifOlderThanMs?: number }
export type RemoveLapsedParams = { dids?: Array<string> }
export type DeviceCommitResult = (
  | { kind: 'ledger' | 'remove'; result: CommitLedgerEntriesResult }
  | { kind: 'invite'; result: CommitInviteResult; invite: Uint8Array }
) & { replay?: boolean }
export type DeviceCommitBuildParams = { group: GroupHandle; snapshot: GroupSnapshot }
export type DeviceCommitBuild = (
  params: DeviceCommitBuildParams,
) => Promise<DeviceCommitResult | null>
export type DeviceCommitParams = {
  build: DeviceCommitBuild
  appData?: Uint8Array
  controllerChains?: DeviceControllerChains
}
export type DeviceLedgerCommitParams = {
  tokens: Array<string>
  appData?: Uint8Array
  controllerChains?: DeviceControllerChains
}
export type DeviceFrameRef = {
  source: string
  membership: number
  topicID: string
  position: string
}
export type GroupMoveStep = 'leaving' | 'checking' | 'switching'
export type GroupHealth = {
  hub: 'connected' | 'connecting' | 'unavailable' | 'none'
  activation: 'active' | 'pending' | 'refused'
  recovery: 'idle' | 'running' | 'stranded' | 'renewalRequired'
  running: boolean
  blocked: null | {
    reason: 'hub' | 'settlement' | 'hook' | 'recoveryRefused' | 'failed'
    error?: unknown
  }
  move: null | { hubURL: string; step: GroupMoveStep; error?: unknown }
}
export type GroupCatchUp = 'current' | 'behind'
export type DeviceGroup<Protocols extends DeviceProtocols> = {
  members: GroupPresence
  recover(): Promise<{ advanced: boolean }>
  catchUp(): Promise<GroupCatchUp>
  health(): GroupHealth
  id: string
  status: 'active' | 'removed'
  forget(): Promise<void>
  anchored: boolean
  creatorManaged: boolean
  hubURL: string | null
  setHub(params: { hub: string }): Promise<void>
  snapshot(): Promise<GroupSnapshot>
  protocol<Name extends keyof Protocols>(name: Name): ProtocolSurface<Protocols[Name]>
  invite(request: Uint8Array, params?: InviteParams): Promise<Uint8Array>
  remove(memberDID: string, params?: RemoveParams): Promise<void>
  commitLedger(params: DeviceLedgerCommitParams): Promise<void>
  commit(params: DeviceCommitParams): Promise<void>
  renewBinding(params: RenewBindingParams): Promise<void>
  dependentsOf(add: string): Promise<Array<{ did: string; leafKey: Uint8Array }>>
  applyReset(params: ApplyResetParams): Promise<void>
  revoke(params: RevokeParams): Promise<'revoked' | 'already-revoked'>
  publishLog(params: PublishLogParams): Promise<void>
  attestTime(params?: AttestTimeParams): Promise<void>
  removeLapsed(params?: RemoveLapsedParams): Promise<void>
  leave(): Promise<void>
  removeLeaving(): Promise<void>
  tunnel<Tunnel extends ProtocolDefinition>(
    params: OpenTunnelRequest,
  ): Promise<ClientTransportOf<Tunnel>>
  stalledFrames(): Array<AppDeliveryStalled>
  retryDelivery(topicID?: string): Promise<void>
  dropFrame(frame: DeviceFrameRef): Promise<void>
}
export type MemberPresence = { memberDID: string; profile: PresenceProfile }
export type GroupPresenceQuery = {
  protocols?: Array<string>
  timeoutMs?: number
  signal?: AbortSignal
}
export type GroupPresence = {
  list(): Promise<Array<MemberPresence>>
  query(params?: GroupPresenceQuery): Promise<Array<MemberPresence>>
}
export type DeviceEventMap = {
  presenceChanged: { groupID: string; memberDID: string; profile: PresenceProfile | null }
  healthChanged: { groupID: string; health: GroupHealth }
  securityNotice: { hubURL: string; previousDID: string; serverDID: string }
  hubChanged: { groupID: string; previousURL: string | null; hubURL: string }
  hubStatus: { hubURL: string; status: HubLikeEvent }
  groupJoined: {
    cause: 'create' | 'join' | 'rejoin'
    snapshot: GroupSnapshot
    appData?: Uint8Array
  }
  stateChanged: StateChange
  groupLeft: { groupID: string }
  outboxCleared: { groupID: string }
  deliveryStalled: AppDeliveryStalled
  deliveryResumed: Omit<AppDeliveryStalled, 'error'>
  groupFailed: { groupID: string; error: unknown }
}
export type DeviceEvents = {
  on<Name extends keyof DeviceEventMap>(
    name: Name,
    listener: (event: DeviceEventMap[Name]) => void,
  ): () => void
}
export type Device<Protocols extends DeviceProtocols> = {
  did: string
  events: DeviceEvents
  groups(): Array<DeviceGroup<Protocols>>
  group(groupID: string): DeviceGroup<Protocols> | undefined
  failedGroups(): Array<{ groupID: string; error: unknown }>
  createGroup(params?: CreateDeviceGroupParams): Promise<DeviceGroup<Protocols>>
  prepareJoin(params?: PrepareJoinParams): Promise<{ requestID: string; request: Uint8Array }>
  cancelJoin(requestID: string): Promise<void>
  readInvite(invite: Uint8Array): Promise<InviteDetails>
  join(invite: Uint8Array): Promise<DeviceGroup<Protocols>>
  forget(groupID: string): Promise<void>
  setPresence(profile: PresenceProfile | null): Promise<void>
  refreshTunnels(): Promise<void>
  networkChanged(): Promise<void>
  retryHubs(): Promise<void>
  dispose(): Promise<void>
}
