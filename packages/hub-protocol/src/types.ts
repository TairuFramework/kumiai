import type { EventEmitter } from '@sozai/event'

import type { ChainView } from './chain-rules.js'

export type StoredTransition = {
  rotation: Uint8Array
  handover: Uint8Array | null
  delegation: Uint8Array | null
}

export type StoredMessage = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: Uint8Array
  nodeID?: string | null
  binding?: TopicBinding | null
  transition?: StoredTransition
  logPosition?: string
}

export type HubAttribution = {
  account: string
  actor: string
  via: 'direct' | 'delegated' | 'group'
}

export type PublishOutcome = 'inserted' | 'deduplicated' | 'no-recipients'

export type OccupancyRow = HubAttribution & { bytes: number; frames: number }

export type PublishParams = {
  chain?: ChainPublish
  attribution?: HubAttribution
  senderDID: string
  topicID: string
  payload: Uint8Array
  expectedHead?: string | null
  publishID?: string
  retain?: 'log' | 'mailbox'
}

export type PublishResult = {
  nodeID: string | null
  sequenceID: string
  deduped: boolean
  outcome: PublishOutcome
  storedBytes: number
}

export type GetDiscoveryOwnerParams = { topicID: string }

export type SubscribeParams = {
  discovery?: 'owner' | 'other'
  requireBound?: string
  chain?: TopicBinding
  subscriberDID: string
  topicID: string
  retention?: number
}

export type ViewExpectation = {
  version: number
  proof: { did: string; revision: number }
}

export type BoundRead = { chainID: string; node?: string; expect: ViewExpectation }

export type ListPendingChainsParams = {
  recipientDID: string
}

export type FetchTopicParams = {
  requireBound?: string
  expectedBinding?: TopicBinding | null
  subscriberDID: string
  topicID: string
  after?: string
  limit?: number
} & (
  | { read?: BoundRead; liveHead?: undefined }
  | { read?: undefined; liveHead: { chainID: string; node: string; expect: ViewExpectation } }
)

export type FetchTopicResult = {
  messages: Array<StoredMessage>
  head: string | null
  oldest: string | null
  gap: boolean
}

export type FetchParams = {
  unboundOnly?: true
  recipientDID: string
  after?: string
  limit?: number
  ack?: Array<string>
}

export type FetchPendingParams = {
  recipientDID: string
  chainID: string
  expect: ViewExpectation
  from?: string
  limit: number
}

export type FetchResult = {
  scannedThrough?: string
  messages: Array<StoredMessage>
  cursor: string | null
  hasMore?: boolean
}

export type AckParams = {
  recipientDID: string
  sequenceIDs: Array<string>
}

export type UnsubscribeParams = {
  subscriberDID: string
  topicID: string
  expectedGeneration?: string
}

export type GetSubscribersParams = {
  topicID: string
}

export type StoreKeyPackageParams = {
  ownerDID: string
  keyPackage: string
  notAfter?: number
}

export type FetchKeyPackagesParams = {
  ownerDID: string
  count?: number
}

export type CountKeyPackagesParams = {
  ownerDID: string
}

export type StoreLastResortKeyPackageParams = {
  ownerDID: string
  keyPackage: string
}

export type FetchLastResortKeyPackageParams = {
  ownerDID: string
}

export type PurgeParams = {
  olderThan: number
}

export type TrimParams = {
  topicID: string
  before: string
}

export type HubStoreEvents = {
  purge: { sequenceIDs: Array<string> }
}

export type HubStore = {
  findAcceptedRotation(params: FindAcceptedRotationParams): Promise<ChainNodeRecord | null>
  adoptByController(params: AdoptByControllerParams): Promise<void>
  registerChain(params: RegisterChainParams): Promise<'registered' | 'existing'>
  bindTopics(params: BindTopicsParams): Promise<void>
  getTopicBinding(params: GetTopicBindingParams): Promise<TopicBinding | null>
  getChainVersion(params: GetChainParams): Promise<number | null>
  getChainView(params: GetChainParams): Promise<ChainView | null>
  getChain(params: GetChainParams): Promise<ChainInfo | null>
  getNode(params: GetNodeParams): Promise<ChainNodeRecord | null>
  recordProof(params: RecordProofParams): Promise<RecordedProof>
  recordRendezvousProof(params: ChainProofParams): Promise<void>
  getProof(params: ChainProofParams): Promise<ChainProofRecord | null>
  occupancy?(): Promise<Array<OccupancyRow>>
  storeID(): Promise<string>
  events: EventEmitter<HubStoreEvents>
  publish(params: PublishParams): Promise<PublishResult>
  fetchPending(params: FetchPendingParams): Promise<FetchResult>
  listPendingChains(params: ListPendingChainsParams): Promise<Array<string>>
  fetch(params: FetchParams): Promise<FetchResult>
  fetchTopic(params: FetchTopicParams): Promise<FetchTopicResult>
  ack(params: AckParams): Promise<void>
  purge(params: PurgeParams): Promise<Array<string>>
  consumeQuota(params: ConsumeQuotaParams): Promise<ConsumeQuotaResult>
  trim(params: TrimParams): Promise<void>
  getDiscoveryOwner(params: GetDiscoveryOwnerParams): Promise<string | null>
  subscribe(params: SubscribeParams): Promise<string>
  unsubscribe(params: UnsubscribeParams): Promise<boolean>
  getSubscribers(params: GetSubscribersParams): Promise<Array<string>>
  storeKeyPackage(params: StoreKeyPackageParams): Promise<void>
  fetchKeyPackages(params: FetchKeyPackagesParams): Promise<Array<string>>
  countKeyPackages(params: CountKeyPackagesParams): Promise<number>
  storeLastResortKeyPackage(params: StoreLastResortKeyPackageParams): Promise<void>
  fetchLastResortKeyPackage(params: FetchLastResortKeyPackageParams): Promise<string | null>
}

export type ChainNodeState = 'live' | 'superseded' | 'dead'

export type ChainTopicKind = 'commit' | 'rendezvous' | 'member'

export type ChainNodeRecord = {
  chainID: string
  nodeID: string
  parentID: string | null
  epoch: number
  key: Uint8Array
  committerDID: string | null
  publishID: string | null
  acceptedSeq: string | null
  rotation: Uint8Array | null
  delegation: Uint8Array | null
  handover: Uint8Array | null
  handoverKey: Uint8Array | null
  state: ChainNodeState
  adoptedChild: string | null
}

export type ChainRecord = {
  version: number
  chainID: string
  genesis: Uint8Array
  genesisKey: Uint8Array
  rendezvousKey: Uint8Array
  initialControllerKey: Uint8Array | null
  rootID: string
  commitTopicID: string
  rendezvousTopicID: string
  controllerSeq: number
  controllerKey: Uint8Array | null
  handoverCount: number
}

export type ChainProofRecord = {
  chainID: string
  did: string
  epochProven: boolean
  rendezvous: boolean
  revision: number
}

export type RegisterChainParams = { chain: ChainRecord; root: ChainNodeRecord }
export type BindTopicsParams = { chainID: string; did: string; topicIDs: Array<string> }
export type GetTopicBindingParams = { topicID: string }
export type GetChainParams = { chainID: string; nodes?: Array<string> }
export type GetNodeParams = { chainID: string; nodeID: string }
export type RecordProofParams = { chainID: string; did: string; nodeID: string }
export type ChainProofParams = { chainID: string; did: string }
export type TopicBinding = { chainID: string; kind: ChainTopicKind }
export type ChainNodeStatus = {
  nodeID: string
  state: ChainNodeState | null
  adoptedChild: string | null
  head: string | null
}
export type ChainInfo = {
  chain: ChainRecord
  handovers: Array<Uint8Array>
  nodes?: Array<ChainNodeStatus>
  controllerKey: Uint8Array | null
}
export type RecordedProof = { node: string; live: boolean; adoptedChild: string | null }

export type ChainPublish =
  | { kind: 'member'; chainID: string; nodeID: string }
  | { kind: 'rendezvous'; chainID: string }
  | {
      kind: 'rotation'
      chainID: string
      parentID: string
      child: ChainNodeRecord
      delegationNonce: string | null
    }
export type FindAcceptedRotationParams = { chainID: string; publishID: string }
export type AdoptByControllerParams = {
  chainID: string
  parentID: string
  childID: string
  seq: number
  controllerKey: Uint8Array
}

export type QuotaCharge = {
  scope: string
  key: string
  amount: number
  limit: number
  windowMs: number
}

export type ConsumeQuotaParams = { charges: Array<QuotaCharge> }

export type ConsumeQuotaResult = { exceeded: number | null }
