import type {
  AckParams,
  AdoptByControllerParams,
  BindTopicsParams,
  ChainInfo,
  ChainNodeRecord,
  ChainProofParams,
  ChainProofRecord,
  ChainRecord,
  ChainView,
  CountKeyPackagesParams,
  FetchKeyPackagesParams,
  FetchLastResortKeyPackageParams,
  FetchParams,
  FetchPendingParams,
  FetchResult,
  FetchTopicParams,
  FetchTopicResult,
  FindAcceptedRotationParams,
  GetChainParams,
  GetNodeParams,
  GetSubscribersParams,
  GetTopicBindingParams,
  HubStore,
  HubStoreEvents,
  PublishParams,
  PublishResult,
  PurgeParams,
  RecordedProof,
  RecordProofParams,
  RegisterChainParams,
  StoredMessage,
  StoreKeyPackageParams,
  StoreLastResortKeyPackageParams,
  SubscribeParams,
  TopicBinding,
  TrimParams,
  UnsubscribeParams,
} from '@kumiai/hub-protocol'
import {
  ChainExistsError,
  ControllerStaleError,
  HeadMismatchError,
  InvalidStatementError,
  isFrameVisible,
  isWitness,
  KeyPackageQuotaExceededError,
  NodeUnknownError,
  NotSubscribedError,
  ProofRequiredError,
  pathHead,
  pathTo,
  planAdoption,
  RetentionExceededError,
  StaleEpochError,
  StaleViewError,
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { equalBytes } from '@sozai/bytes'
import { EventEmitter } from '@sozai/event'
import type { Now } from '@sozai/runtime'

type RetentionClass = 'log' | 'mailbox'

type LogEntry = {
  sequenceID: string
  senderDID: string
  topicID: string
  payload: Uint8Array
  nodeID: string | null
  storedAt: number
  retain: RetentionClass
  pendingFor: Set<string>
}

export type MemoryStoreRetention = {
  default?: number
  max?: number
}

export type MemoryStoreOptions = {
  now?: Now
  tombstoneRetention?: number
  maxDepth?: number
  retention?: MemoryStoreRetention
  maxKeyPackagesPerDID?: number
  maxSubscriptionsPerDID?: number
}

const DEFAULT_MAX_DEPTH = 1000
const DEFAULT_MAX_RETENTION = 2_592_000

function formatSequenceID(counter: number): string {
  return String(counter).padStart(12, '0')
}

type StoredKeyPackage = { keyPackage: string; notAfter?: number }

function isLive(entry: StoredKeyPackage, nowSeconds: number): boolean {
  return entry.notAfter == null || entry.notAfter > nowSeconds
}

export function createMemoryStore(options: MemoryStoreOptions = {}): HubStore {
  const wallNow = options.now ?? (() => Date.now())
  const tombstoneRetention = options.tombstoneRetention ?? 2_592_000
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const defaultRetention = options.retention?.default ?? 0
  const maxRetention = options.retention?.max ?? DEFAULT_MAX_RETENTION
  const maxKeyPackagesPerDID = options.maxKeyPackagesPerDID ?? 100
  const maxSubscriptionsPerDID = options.maxSubscriptionsPerDID ?? 1000
  let counter = 0
  const entries = new Map<string, LogEntry>()
  const topicLogs = new Map<string, Array<string>>()
  const heads = new Map<string, string>()
  const removedFrames = new Map<
    string,
    { topicID: string; nodeID: string; sequenceID: string; storedAt: number }
  >()
  const tombstoneFloors = new Map<string, string>()
  const removedThrough = new Map<string, string>()
  const deliveries = new Map<string, Array<string>>()
  const publishRecords = new Map<string, { sequenceID: string; nodeID: string | null }>()
  const subscriptions = new Map<string, Map<string, { retention: number; generation: string }>>()
  let subscriptionCounter = 0n
  const subsByDID = new Map<string, Set<string>>()
  const keyPackages = new Map<string, Array<StoredKeyPackage>>()
  const lastResortKeyPackages = new Map<string, string>()
  const events = new EventEmitter<HubStoreEvents>()

  const chains = new Map<string, ChainRecord>()
  const nodes = new Map<string, Map<string, ChainNodeRecord>>()
  const nodesByAcceptedSeq = new Map<string, ChainNodeRecord>()
  const acceptedRotations = new Map<string, Map<string, ChainNodeRecord>>()
  const bindings = new Map<string, TopicBinding>()
  const proofs = new Map<string, Map<string, ChainProofRecord>>()
  const proofNodes = new Map<string, Map<string, Set<string>>>()

  const commitHeads = new Map<string, Map<string, string>>()
  const nonces = new Map<string, Set<string>>()
  const handovers = new Map<string, Array<Uint8Array>>()

  function chainView(chainID: string): ChainView {
    const chain = chains.get(chainID)
    const chainNodes = nodes.get(chainID)
    if (chain == null || chainNodes == null) throw new NodeUnknownError(chainID)
    return { chain, nodes: chainNodes, commitHeadByNode: commitHeads.get(chainID) ?? new Map() }
  }

  function adopt(view: ChainView, childID: string): void {
    const plan = planAdoption(view, childID)
    let deepestID = childID
    while (view.nodes.get(deepestID)?.adoptedChild != null) {
      deepestID = view.nodes.get(deepestID)?.adoptedChild ?? deepestID
    }
    const path = pathTo(view, deepestID).filter((node) => node.handover !== null)
    for (const node of path) {
      if (node.handoverKey == null) throw new InvalidStatementError('Missing handover key')
    }
    const parent = view.nodes.get(plan.superseded)
    if (parent == null) throw new NodeUnknownError(plan.superseded)
    parent.state = 'superseded'
    parent.adoptedChild = childID
    for (const nodeID of plan.dead) {
      const node = view.nodes.get(nodeID)
      if (node != null) node.state = 'dead'
    }
    const deepest = path.at(-1)
    view.chain.controllerKey =
      (deepest?.handoverKey ?? view.chain.initialControllerKey)?.slice() ?? null
    view.chain.version += 1
    view.chain.handoverCount = path.length
    handovers.set(
      view.chain.chainID,
      path.flatMap((node) => (node.handover == null ? [] : [node.handover])),
    )
  }

  function assertBinding(topicID: string, input?: PublishParams['chain'] | TopicBinding): void {
    const binding = bindings.get(topicID)
    if (input == null) {
      if (binding != null) throw new ProofRequiredError(topicID)
    } else if (
      binding?.chainID !== input.chainID ||
      binding.kind !== (input.kind === 'rotation' ? 'commit' : input.kind)
    ) {
      throw new InvalidStatementError('Topic binding mismatch')
    }
  }

  function topicInUse(topicID: string): boolean {
    return (
      bindings.has(topicID) ||
      (subscriptions.get(topicID)?.size ?? 0) > 0 ||
      Array.from(entries.values()).some((entry) => entry.topicID === topicID)
    )
  }

  function retentionOf(topicID: string, floor: number): number {
    let retention = Math.max(floor, defaultRetention)
    const subscribers = subscriptions.get(topicID)
    if (subscribers != null) {
      for (const requested of subscribers.values()) {
        if (requested.retention > retention) retention = requested.retention
      }
    }
    return retention
  }

  function removeEntry(sequenceID: string): void {
    const entry = entries.get(sequenceID)
    if (entry == null) return
    if (entry.retain === 'log') {
      if (entry.nodeID != null) {
        removedFrames.set(sequenceID, {
          topicID: entry.topicID,
          nodeID: entry.nodeID,
          sequenceID,
          storedAt: entry.storedAt,
        })
      }
      const removed = removedThrough.get(entry.topicID)
      if (removed == null || sequenceID > removed) removedThrough.set(entry.topicID, sequenceID)
    }
    for (const recipientDID of entry.pendingFor) {
      const list = deliveries.get(recipientDID)
      if (list != null) {
        const index = list.indexOf(sequenceID)
        if (index !== -1) list.splice(index, 1)
      }
    }
    const log = topicLogs.get(entry.topicID)
    if (log != null) {
      const index = log.indexOf(sequenceID)
      if (index !== -1) log.splice(index, 1)
      if (log.length === 0) topicLogs.delete(entry.topicID)
    }
    entries.delete(sequenceID)
  }

  function dropDelivery(recipientDID: string, sequenceID: string): void {
    const list = deliveries.get(recipientDID)
    if (list != null) {
      const index = list.indexOf(sequenceID)
      if (index !== -1) list.splice(index, 1)
    }
    const entry = entries.get(sequenceID)
    if (entry == null) return
    entry.pendingFor.delete(recipientDID)
    if (entry.retain === 'mailbox' && entry.pendingFor.size === 0) {
      removeEntry(sequenceID)
    }
  }

  function asStoredMessage(entry: LogEntry): StoredMessage {
    const binding = bindings.get(entry.topicID)
    const chain = binding == null ? null : chains.get(binding.chainID)
    const child =
      chain?.commitTopicID === entry.topicID ? nodesByAcceptedSeq.get(entry.sequenceID) : null
    return {
      sequenceID: entry.sequenceID,
      senderDID: entry.senderDID,
      topicID: entry.topicID,
      payload: entry.payload,
      nodeID: entry.nodeID,
      ...(entry.retain === 'log' ? { logPosition: entry.sequenceID } : {}),
      ...(child?.rotation == null
        ? {}
        : {
            transition: {
              rotation: new Uint8Array(child.rotation),
              handover: child.handover == null ? null : new Uint8Array(child.handover),
              delegation: child.delegation == null ? null : new Uint8Array(child.delegation),
            },
          }),
    }
  }

  return {
    async registerChain({ chain, root }: RegisterChainParams): Promise<'registered' | 'existing'> {
      const existing = chains.get(chain.chainID)
      if (existing != null) {
        if (equalBytes(existing.genesis, chain.genesis)) return 'existing'
        throw new ChainExistsError(chain.chainID)
      }
      for (const topicID of [chain.commitTopicID, chain.rendezvousTopicID]) {
        if (topicInUse(topicID)) throw new TopicInUseError(topicID)
      }
      if (chain.commitTopicID === chain.rendezvousTopicID)
        throw new TopicInUseError(chain.commitTopicID)
      chains.set(chain.chainID, structuredClone({ ...chain, version: 1 }))
      nodes.set(chain.chainID, new Map([[root.nodeID, structuredClone(root)]]))
      bindings.set(chain.commitTopicID, { chainID: chain.chainID, kind: 'commit' })
      bindings.set(chain.rendezvousTopicID, { chainID: chain.chainID, kind: 'rendezvous' })
      return 'registered'
    },

    async bindTopics({ chainID, did, topicIDs }: BindTopicsParams): Promise<void> {
      const proven = proofNodes.get(chainID)?.get(did)
      if (proven == null || proven.size === 0) throw new ProofRequiredError(did)
      const chainNodes = nodes.get(chainID)
      const possessed = [...proven].map((nodeID) => chainNodes?.get(nodeID))
      if (!possessed.some((node) => node?.state === 'live')) {
        if (possessed.some((node) => node?.state === 'superseded')) throw new StaleEpochError(did)
        throw new SupersededError(did)
      }
      for (const topicID of topicIDs) {
        const binding = bindings.get(topicID)
        if (binding?.chainID === chainID) continue
        if (topicInUse(topicID)) throw new TopicInUseError(topicID)
      }
      for (const topicID of topicIDs) {
        if (!bindings.has(topicID)) bindings.set(topicID, { chainID, kind: 'member' })
      }
    },

    async getTopicBinding({ topicID }: GetTopicBindingParams): Promise<TopicBinding | null> {
      return structuredClone(bindings.get(topicID) ?? null)
    },

    async getChainVersion({ chainID }: GetChainParams): Promise<number | null> {
      return chains.get(chainID)?.version ?? null
    },

    async getChainView({ chainID }: GetChainParams): Promise<ChainView | null> {
      return chains.has(chainID) ? structuredClone(chainView(chainID)) : null
    },

    async getChain({ chainID, nodes: requestedNodes }: GetChainParams): Promise<ChainInfo | null> {
      const chain = chains.get(chainID)
      const view = chain != null && requestedNodes?.length ? chainView(chainID) : null
      return chain == null
        ? null
        : structuredClone({
            chain,
            handovers: handovers.get(chainID) ?? [],
            controllerKey: chain.controllerKey,
            ...(requestedNodes == null
              ? {}
              : {
                  nodes: requestedNodes.map((nodeID) => {
                    const node = view?.nodes.get(nodeID)
                    return {
                      nodeID,
                      state: node?.state ?? null,
                      adoptedChild: node?.adoptedChild ?? null,
                      head: view !== null && node != null ? pathHead(view, nodeID) : null,
                    }
                  }),
                }),
          })
    },

    async getNode({ chainID, nodeID }: GetNodeParams): Promise<ChainNodeRecord | null> {
      return structuredClone(nodes.get(chainID)?.get(nodeID) ?? null)
    },

    async recordProof({ chainID, did, nodeID }: RecordProofParams): Promise<RecordedProof> {
      const node = nodes.get(chainID)?.get(nodeID)
      if (node == null) throw new NodeUnknownError(nodeID)
      const view = chainView(chainID)
      const parent = node.parentID == null ? undefined : view.nodes.get(node.parentID)
      if (
        parent?.state === 'live' &&
        parent.adoptedChild !== nodeID &&
        isWitness({ provenNodes: proofNodes.get(chainID)?.get(did) ?? new Set(), child: node, did })
      )
        adopt(view, nodeID)
      const byDID = proofs.get(chainID) ?? new Map<string, ChainProofRecord>()
      const existing = byDID.get(did)
      byDID.set(did, {
        chainID,
        did,
        firstNode: existing?.firstNode ?? nodeID,
        latestNode: nodeID,
        rendezvous: existing?.rendezvous ?? false,
      })
      proofs.set(chainID, byDID)
      const history = proofNodes.get(chainID) ?? new Map<string, Set<string>>()
      const seen = history.get(did) ?? new Set<string>()
      seen.add(nodeID)
      history.set(did, seen)
      proofNodes.set(chainID, history)
      return {
        node: nodeID,
        live: node.state === 'live',
        adoptedChild: parent?.adoptedChild ?? null,
      }
    },

    async recordRendezvousProof({ chainID, did }: ChainProofParams): Promise<void> {
      if (!chains.has(chainID)) throw new NodeUnknownError(chainID)
      const byDID = proofs.get(chainID) ?? new Map<string, ChainProofRecord>()
      const existing = byDID.get(did)
      byDID.set(did, {
        chainID,
        did,
        firstNode: existing?.firstNode ?? null,
        latestNode: existing?.latestNode ?? null,
        rendezvous: true,
      })
      proofs.set(chainID, byDID)
    },

    async getProof({ chainID, did }: ChainProofParams): Promise<ChainProofRecord | null> {
      return structuredClone(proofs.get(chainID)?.get(did) ?? null)
    },
    async findAcceptedRotation({
      chainID,
      publishID,
    }: FindAcceptedRotationParams): Promise<ChainNodeRecord | null> {
      return structuredClone(acceptedRotations.get(chainID)?.get(publishID) ?? null)
    },

    async adoptByController({
      chainID,
      parentID,
      childID,
      seq,
      controllerKey,
    }: AdoptByControllerParams): Promise<void> {
      const view = chainView(chainID)
      if (view.chain.controllerKey == null || !equalBytes(controllerKey, view.chain.controllerKey))
        throw new ControllerStaleError(chainID)
      const child = view.nodes.get(childID)
      const parent = view.nodes.get(parentID)
      if (child == null || parent == null) throw new NodeUnknownError(childID)
      if (child.parentID !== parentID) throw new InvalidStatementError(childID)
      if (parent.adoptedChild === childID) return
      if (seq !== view.chain.controllerSeq + 1) throw new ControllerStaleError(chainID)
      adopt(view, childID)
      view.chain.controllerSeq = seq
    },
    events,
    async publish(params: PublishParams): Promise<PublishResult> {
      assertBinding(params.topicID, params.chain)
      const input = params.chain
      const rotation = input?.kind === 'rotation' ? input : null
      const retain: RetentionClass = rotation == null ? (params.retain ?? 'mailbox') : 'log'
      let nodeID: string | null = null
      let view: ChainView | undefined
      if (input != null) {
        view = chainView(input.chainID)
        if (rotation != null) {
          const accepted =
            params.publishID == null
              ? null
              : acceptedRotations.get(input.chainID)?.get(params.publishID)
          if (accepted != null) {
            if (
              accepted.rotation == null ||
              rotation.child.rotation == null ||
              !equalBytes(accepted.rotation, rotation.child.rotation) ||
              accepted.committerDID !== params.senderDID
            )
              throw new InvalidStatementError('Rotation replay mismatch')
            if (accepted.acceptedSeq == null)
              throw new InvalidStatementError('Missing accepted sequence')
            return {
              sequenceID: accepted.acceptedSeq,
              nodeID: accepted.parentID,
              deduped: true,
              outcome: 'deduplicated',
              storedBytes: 0,
            }
          }
          const parent = view.nodes.get(rotation.parentID)
          if (parent == null) throw new NodeUnknownError(rotation.parentID)
          if (parent.state !== 'live') throw new SupersededError(parent.nodeID)
          if (
            rotation.delegationNonce == null &&
            !proofNodes.get(input.chainID)?.get(params.senderDID)?.has(parent.nodeID)
          )
            throw new ProofRequiredError(params.senderDID)
          if (view.nodes.has(rotation.child.nodeID))
            throw new InvalidStatementError(rotation.child.nodeID)
          if (
            params.publishID == null ||
            params.expectedHead === undefined ||
            (params.retain != null && params.retain !== 'log') ||
            rotation.child.publishID !== params.publishID ||
            rotation.child.committerDID !== params.senderDID
          )
            throw new InvalidStatementError('Invalid rotation inputs')
          if (pathHead(view, parent.nodeID) !== params.expectedHead)
            throw new HeadMismatchError(parent.nodeID)
          if (
            rotation.delegationNonce != null &&
            nonces.get(input.chainID)?.has(rotation.delegationNonce)
          )
            throw new InvalidStatementError('Spent delegation nonce')
          nodeID = parent.nodeID
        } else {
          if (input.kind === 'member') {
            const node = view.nodes.get(input.nodeID)
            if (node == null) throw new NodeUnknownError(input.nodeID)
            if (!proofNodes.get(input.chainID)?.get(params.senderDID)?.has(input.nodeID))
              throw new ProofRequiredError(params.senderDID)
            nodeID = input.nodeID
          } else {
            const proof = proofs.get(input.chainID)?.get(params.senderDID)
            if (proof == null || (!proof.rendezvous && proof.latestNode == null))
              throw new ProofRequiredError(params.senderDID)
          }
        }
      }

      if (rotation == null && params.publishID != null) {
        const accepted = publishRecords.get(JSON.stringify([params.topicID, params.publishID]))
        if (accepted !== undefined) {
          return {
            sequenceID: accepted.sequenceID,
            nodeID: accepted.nodeID,
            deduped: true,
            outcome: 'deduplicated',
            storedBytes: 0,
          }
        }
      }

      if (input?.kind === 'member') {
        const node = view?.nodes.get(input.nodeID)
        if (node?.state === 'superseded') throw new StaleEpochError(input.nodeID)
        if (node?.state === 'dead') throw new SupersededError(input.nodeID)
      }

      if (rotation == null && params.expectedHead !== undefined) {
        const head = heads.get(params.topicID) ?? null
        if (head !== params.expectedHead) {
          throw new HeadMismatchError(
            `Publish to ${params.topicID} expected head ${params.expectedHead ?? 'null'}, but the head is ${head ?? 'null'}`,
          )
        }
      }

      counter++
      const sequenceID = formatSequenceID(counter)
      if (rotation == null && params.publishID != null) {
        publishRecords.set(JSON.stringify([params.topicID, params.publishID]), {
          sequenceID,
          nodeID,
        })
      }

      if (rotation != null && view != null) {
        if (rotation.delegationNonce != null) {
          const spent = nonces.get(rotation.chainID) ?? new Set<string>()
          spent.add(rotation.delegationNonce)
          nonces.set(rotation.chainID, spent)
        }
      }

      if (retain === 'log') {
        heads.set(params.topicID, sequenceID)
      }

      const recipients = new Set<string>()
      const subscribers = subscriptions.get(params.topicID)
      if (subscribers != null) {
        for (const subscriberDID of subscribers.keys()) {
          if (subscriberDID !== params.senderDID) recipients.add(subscriberDID)
        }
      }

      if (retain === 'mailbox' && recipients.size === 0) {
        return { sequenceID, nodeID, deduped: false, outcome: 'no-recipients', storedBytes: 0 }
      }

      if (view != null && nodeID != null && params.topicID === view.chain.commitTopicID) {
        const byNode = commitHeads.get(view.chain.chainID) ?? new Map<string, string>()
        byNode.set(nodeID, sequenceID)
        commitHeads.set(view.chain.chainID, byNode)
      }

      const entry: LogEntry = {
        sequenceID,
        senderDID: params.senderDID,
        topicID: params.topicID,
        payload: params.payload,
        nodeID,
        storedAt: wallNow(),
        retain,
        pendingFor: recipients,
      }
      entries.set(sequenceID, entry)
      if (rotation != null && view != null) {
        view.chain.version += 1
        const node: ChainNodeRecord = structuredClone({
          ...rotation.child,
          state: 'live',
          acceptedSeq: sequenceID,
        })
        view.nodes.set(rotation.child.nodeID, node)
        nodesByAcceptedSeq.set(sequenceID, node)
        if (node.publishID != null) {
          const byPublishID =
            acceptedRotations.get(node.chainID) ?? new Map<string, ChainNodeRecord>()
          byPublishID.set(node.publishID, node)
          acceptedRotations.set(node.chainID, byPublishID)
        }
      }

      let log = topicLogs.get(params.topicID)
      if (log == null) {
        log = []
        topicLogs.set(params.topicID, log)
      }
      log.push(sequenceID)

      for (const recipientDID of recipients) {
        let list = deliveries.get(recipientDID)
        if (list == null) {
          list = []
          deliveries.set(recipientDID, list)
        }
        list.push(sequenceID)
      }

      if (retain === 'log') {
        let logDepth = 0
        for (const id of log) {
          if (entries.get(id)?.retain === 'log') logDepth++
        }
        while (logDepth > maxDepth) {
          const oldestLog = log.find((id) => entries.get(id)?.retain === 'log')
          if (oldestLog == null) break
          removeEntry(oldestLog)
          logDepth--
        }
      }

      return {
        sequenceID,
        deduped: false,
        outcome: 'inserted',
        nodeID,
        storedBytes: params.payload.byteLength,
      }
    },

    async fetchPending(params: FetchPendingParams): Promise<FetchResult> {
      const available = (deliveries.get(params.recipientDID) ?? []).filter((sequenceID) => {
        const entry = entries.get(sequenceID)
        return (
          entry != null &&
          bindings.get(entry.topicID)?.chainID === params.chainID &&
          (params.from == null || sequenceID >= params.from)
        )
      })
      const messages = available.slice(0, params.limit).flatMap((sequenceID) => {
        const entry = entries.get(sequenceID)
        return entry == null
          ? []
          : [
              {
                ...asStoredMessage(entry),
                binding: structuredClone(bindings.get(entry.topicID) ?? null),
              },
            ]
      })
      return {
        messages,
        cursor: messages.at(-1)?.sequenceID ?? null,
        ...(available.length > params.limit ? { hasMore: true } : {}),
      }
    },

    async listPendingChains({ recipientDID }: { recipientDID: string }): Promise<Array<string>> {
      const chainIDs = new Set<string>()
      for (const sequenceID of deliveries.get(recipientDID) ?? []) {
        const entry = entries.get(sequenceID)
        const binding = entry == null ? null : bindings.get(entry.topicID)
        if (binding != null) chainIDs.add(binding.chainID)
      }
      return Array.from(chainIDs)
    },

    async fetch(params: FetchParams): Promise<FetchResult> {
      if (params.ack != null && params.ack.length > 0) {
        for (const sequenceID of params.ack) {
          dropDelivery(params.recipientDID, sequenceID)
        }
      }

      const pending = deliveries.get(params.recipientDID)
      if (pending == null || pending.length === 0) {
        return { messages: [], cursor: null }
      }

      let startIndex = pending.length
      if (params.after == null) {
        startIndex = 0
      } else {
        for (let index = 0; index < pending.length; index++) {
          const sequenceID = pending[index]
          if (sequenceID !== undefined && sequenceID > params.after) {
            startIndex = index
            break
          }
        }
      }

      const available = pending.slice(startIndex)
      const limit = params.limit ?? available.length
      const selected = available.slice(0, limit)
      const hasMore = available.length > limit

      const resultMessages: Array<StoredMessage> = []
      for (const sequenceID of selected) {
        const entry = entries.get(sequenceID)
        if (entry != null) {
          resultMessages.push({
            ...asStoredMessage(entry),
            binding: structuredClone(bindings.get(entry.topicID) ?? null),
          })
        }
      }

      const cursor = resultMessages.at(-1)?.sequenceID ?? null

      const result: FetchResult = { messages: resultMessages, cursor }
      if (hasMore) {
        result.hasMore = true
      }
      return result
    },

    async fetchTopic(params: FetchTopicParams): Promise<FetchTopicResult> {
      if (params.expectedBinding !== undefined) {
        const binding = bindings.get(params.topicID) ?? null
        if (
          binding?.chainID !== params.expectedBinding?.chainID ||
          binding?.kind !== params.expectedBinding?.kind
        )
          throw new StaleViewError('Topic binding changed')
      }
      const state = params.liveHead ?? params.scope
      const chain = state == null ? null : chains.get(state.chainID)
      if (state != null) {
        const expected = state.expect
        const proof = proofs.get(state.chainID)?.get(params.subscriberDID)
        if (
          chain?.version !== expected.version ||
          expected.proof.did !== params.subscriberDID ||
          proof == null ||
          proof.firstNode !== expected.proof.firstNode ||
          proof.latestNode !== expected.proof.latestNode
        ) {
          throw new StaleViewError('Chain version or reader proof changed')
        }
      }
      const nodeHead = (nodeID: string) => {
        if (state == null) return null
        return (
          commitHeads.get(state.chainID)?.get(nodeID) ??
          nodes.get(state.chainID)?.get(nodeID)?.acceptedSeq ??
          null
        )
      }
      if (params.liveHead != null) {
        return { messages: [], head: nodeHead(params.liveHead.node), oldest: null, gap: false }
      }

      if (!subscriptions.get(params.topicID)?.has(params.subscriberDID)) {
        throw new NotSubscribedError(
          `${params.subscriberDID} is not a subscriber of ${params.topicID}`,
        )
      }

      const scope = params.scope
      const visible = (frame: { nodeID: string | null; sequenceID: string }) => {
        if (scope == null) return true
        if (frame.nodeID == null) throw new NodeUnknownError('Missing frame node')
        return isFrameVisible({ scope, frame: { ...frame, nodeID: frame.nodeID } })
      }
      const log = (topicLogs.get(params.topicID) ?? []).filter((sequenceID) => {
        const entry = entries.get(sequenceID)
        return entry?.retain === 'log' && visible(entry)
      })
      const removed =
        scope == null
          ? []
          : [...removedFrames.values()].filter((frame) => {
              return frame.topicID === params.topicID && visible(frame)
            })
      const after = params.after
      const selected = after == null ? log : log.filter((sequenceID) => sequenceID > after)
      const limited = params.limit == null ? selected : selected.slice(0, params.limit)

      const messages: Array<StoredMessage> = []
      for (const sequenceID of limited) {
        const entry = entries.get(sequenceID)
        if (entry != null) {
          messages.push(asStoredMessage(entry))
        }
      }

      let head = heads.get(params.topicID) ?? null
      if (scope != null && chain != null) {
        head =
          chain.commitTopicID === params.topicID
            ? nodeHead(scope.node)
            : ([...log, ...removed.map((frame) => frame.sequenceID)].sort().at(-1) ?? null)
      }
      const floor = tombstoneFloors.get(params.topicID)
      const gap =
        scope != null && (floor == null || (after != null && after >= floor))
          ? removed.some((frame) => after == null || frame.sequenceID > after)
          : removedThrough.has(params.topicID) &&
            (after == null || (removedThrough.get(params.topicID) as string) > after)

      return { messages, head, oldest: log[0] ?? null, gap }
    },

    async trim(params: TrimParams): Promise<void> {
      const log = topicLogs.get(params.topicID)
      if (log == null) return
      for (const sequenceID of [...log]) {
        if (sequenceID < params.before && entries.get(sequenceID)?.retain === 'log') {
          removeEntry(sequenceID)
        }
      }
    },

    async ack(params: AckParams): Promise<void> {
      for (const sequenceID of params.sequenceIDs) {
        dropDelivery(params.recipientDID, sequenceID)
      }
    },

    async purge(params: PurgeParams): Promise<Array<string>> {
      const now = wallNow()
      const purgedIDs: Array<string> = []
      const retainedTopics = new Set<string>()
      for (const [sequenceID, entry] of entries) {
        if (entry.retain === 'log' && retainedTopics.has(entry.topicID)) continue
        const retention = retentionOf(entry.topicID, params.olderThan)
        if (entry.storedAt <= now - retention * 1000) {
          purgedIDs.push(sequenceID)
        } else if (entry.retain === 'log') {
          retainedTopics.add(entry.topicID)
        }
      }
      for (const sequenceID of purgedIDs) {
        removeEntry(sequenceID)
      }
      for (const [sequenceID, frame] of removedFrames) {
        if (frame.storedAt >= now - tombstoneRetention * 1000) continue
        const floor = tombstoneFloors.get(frame.topicID)
        if (floor == null || sequenceID > floor) tombstoneFloors.set(frame.topicID, sequenceID)
        removedFrames.delete(sequenceID)
      }
      if (purgedIDs.length > 0) {
        await events.emit('purge', { sequenceIDs: purgedIDs })
      }
      return purgedIDs
    },

    async subscribe(params: SubscribeParams): Promise<string> {
      assertBinding(params.topicID, params.chain)
      const requested = params.retention ?? defaultRetention
      if (requested > maxRetention) {
        throw new RetentionExceededError(
          `Requested retention of ${requested}s exceeds the maximum of ${maxRetention}s`,
        )
      }

      const held = subsByDID.get(params.subscriberDID)
      const alreadyHeld = held?.has(params.topicID) ?? false
      if (!alreadyHeld && (held?.size ?? 0) >= maxSubscriptionsPerDID) {
        throw new SubscriptionQuotaExceededError(
          `DID ${params.subscriberDID} exceeds the maximum of ${maxSubscriptionsPerDID} subscriptions`,
        )
      }

      let subscribers = subscriptions.get(params.topicID)
      if (subscribers == null) {
        subscribers = new Map()
        subscriptions.set(params.topicID, subscribers)
      }
      const generation = String(++subscriptionCounter)
      subscribers.set(params.subscriberDID, { retention: requested, generation })

      let ownTopics = subsByDID.get(params.subscriberDID)
      if (ownTopics == null) {
        ownTopics = new Set()
        subsByDID.set(params.subscriberDID, ownTopics)
      }
      ownTopics.add(params.topicID)
      return generation
    },

    async unsubscribe({
      subscriberDID,
      topicID,
      expectedGeneration,
    }: UnsubscribeParams): Promise<boolean> {
      const subscribers = subscriptions.get(topicID)
      const current = subscribers?.get(subscriberDID)
      if (expectedGeneration != null && current?.generation !== expectedGeneration) return false
      const removed = current != null
      if (subscribers != null) {
        subscribers.delete(subscriberDID)
        if (subscribers.size === 0) {
          subscriptions.delete(topicID)
        }
      }
      const ownTopics = subsByDID.get(subscriberDID)
      if (ownTopics != null) {
        ownTopics.delete(topicID)
        if (ownTopics.size === 0) subsByDID.delete(subscriberDID)
      }
      const pending = deliveries.get(subscriberDID)
      if (pending != null) {
        for (const sequenceID of [...pending]) {
          if (entries.get(sequenceID)?.topicID === topicID) {
            dropDelivery(subscriberDID, sequenceID)
          }
        }
      }
      return removed
    },

    async getSubscribers({ topicID }: GetSubscribersParams): Promise<Array<string>> {
      const subscribers = subscriptions.get(topicID)
      return subscribers == null ? [] : [...subscribers.keys()]
    },

    async storeKeyPackage({
      ownerDID,
      keyPackage,
      notAfter,
    }: StoreKeyPackageParams): Promise<void> {
      let packages = keyPackages.get(ownerDID)
      if (packages == null) {
        packages = []
        keyPackages.set(ownerDID, packages)
      }
      const nowSeconds = Math.floor(wallNow() / 1000)
      const live = packages.filter((entry) => isLive(entry, nowSeconds))
      if (live.length !== packages.length) {
        packages.length = 0
        packages.push(...live)
      }
      if (packages.length >= maxKeyPackagesPerDID) {
        throw new KeyPackageQuotaExceededError(
          `DID ${ownerDID} exceeds the maximum of ${maxKeyPackagesPerDID} stored key packages`,
        )
      }
      packages.push({ keyPackage, ...(notAfter != null ? { notAfter } : {}) })
    },

    async fetchKeyPackages({ ownerDID, count }: FetchKeyPackagesParams): Promise<Array<string>> {
      const packages = keyPackages.get(ownerDID)
      if (packages == null || packages.length === 0) return []
      const nowSeconds = Math.floor(wallNow() / 1000)
      const served: Array<string> = []
      const n = count ?? 1
      while (packages.length > 0 && served.length < n) {
        const entry = packages.shift() as StoredKeyPackage
        if (isLive(entry, nowSeconds)) served.push(entry.keyPackage)
      }
      return served
    },

    async countKeyPackages({ ownerDID }: CountKeyPackagesParams): Promise<number> {
      const packages = keyPackages.get(ownerDID)
      if (packages == null) return 0
      const nowSeconds = Math.floor(wallNow() / 1000)
      return packages.filter((entry) => isLive(entry, nowSeconds)).length
    },

    async storeLastResortKeyPackage({
      ownerDID,
      keyPackage,
    }: StoreLastResortKeyPackageParams): Promise<void> {
      lastResortKeyPackages.set(ownerDID, keyPackage)
    },

    async fetchLastResortKeyPackage({
      ownerDID,
    }: FetchLastResortKeyPackageParams): Promise<string | null> {
      return lastResortKeyPackages.get(ownerDID) ?? null
    },
  }
}
