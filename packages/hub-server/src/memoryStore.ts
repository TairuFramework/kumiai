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
  ConsumeQuotaParams,
  ConsumeQuotaResult,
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
  ListPendingChainsParams,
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
  assertQuotaCharges,
  ChainExistsError,
  ControllerStaleError,
  HeadMismatchError,
  InvalidStatementError,
  isWitness,
  KeyPackageQuotaExceededError,
  NodeUnknownError,
  NotSubscribedError,
  ProofRequiredError,
  pathHead,
  pathTo,
  planAdoption,
  QUOTA_RETENTION_MS,
  RetentionExceededError,
  StaleEpochError,
  StaleViewError,
  SubscriptionQuotaExceededError,
  SupersededError,
  TopicDeniedError,
  TopicInUseError,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import { equalBytes } from '@sozai/bytes'
import { EventEmitter } from '@sozai/event'
import { createRuntime, type Now, type Runtime } from '@sozai/runtime'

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
  runtime?: Runtime
  now?: Now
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
  const runtime = options.runtime ?? createRuntime()
  const storeID = runtime.getRandomID()
  const wallNow = options.now ?? runtime.now
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH
  const defaultRetention = options.retention?.default ?? 0
  const maxRetention = options.retention?.max ?? DEFAULT_MAX_RETENTION
  const maxKeyPackagesPerDID = options.maxKeyPackagesPerDID ?? 100
  const maxSubscriptionsPerDID = options.maxSubscriptionsPerDID ?? 1000
  let counter = 0
  const quotas = new Map<string, Map<string, { startedAt: number; used: number }>>()
  const entries = new Map<string, LogEntry>()
  const topicLogs = new Map<string, Array<string>>()
  const heads = new Map<string, string>()
  const nodeRemovals = new Map<string, Map<string, string>>()
  const removedThrough = new Map<string, string>()
  const discoveryOwners = new Map<string, string>()
  const deliveries = new Map<string, Array<string>>()
  const publishRecords = new Map<
    string,
    { sequenceID: string; nodeID: string | null; senderDID: string }
  >()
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

  function validateRead({
    chainID,
    did,
    expect,
  }: {
    chainID: string
    did: string
    expect: FetchPendingParams['expect']
  }): ChainProofRecord {
    const proof = proofs.get(chainID)?.get(did)
    if (
      chains.get(chainID)?.version !== expect.version ||
      expect.proof.did !== did ||
      proof == null ||
      proof.revision !== expect.proof.revision
    )
      throw new StaleViewError('Chain version or reader proof changed')
    return proof
  }

  function removeEntry(sequenceID: string): void {
    const entry = entries.get(sequenceID)
    if (entry == null) return
    if (entry.retain === 'log') {
      if (entry.nodeID != null) {
        const maxima = nodeRemovals.get(entry.topicID) ?? new Map<string, string>()
        const previous = maxima.get(entry.nodeID)
        if (previous == null || sequenceID > previous) maxima.set(entry.nodeID, sequenceID)
        nodeRemovals.set(entry.topicID, maxima)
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
    storeID: async () => storeID,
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
      const possessed = [...proven].sort().map((nodeID) => chainNodes?.get(nodeID))
      if (!possessed.some((node) => node?.state === 'live')) {
        const superseded = possessed.find((node) => node?.state === 'superseded')
        if (superseded != null) throw new StaleEpochError(superseded.nodeID)
        const dead = possessed.find((node) => node?.state === 'dead')
        if (dead == null) throw new NodeUnknownError(chainID)
        throw new SupersededError(dead.nodeID)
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
        epochProven: true,
        revision:
          (existing?.revision ?? 0) + (proofNodes.get(chainID)?.get(did)?.has(nodeID) ? 0 : 1),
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
        epochProven: existing?.epochProven ?? false,
        revision: (existing?.revision ?? 0) + (existing?.rendezvous ? 0 : 1),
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
            throw new HeadMismatchError('Head mismatch')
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
            if (proof == null || (!proof.rendezvous && !proof.epochProven))
              throw new ProofRequiredError(params.senderDID)
          }
        }
      }

      if (rotation == null && params.publishID != null) {
        const accepted = publishRecords.get(JSON.stringify([params.topicID, params.publishID]))
        if (accepted !== undefined) {
          if (input?.kind === 'member' && accepted.senderDID !== params.senderDID)
            throw new InvalidStatementError('Publish replay sender mismatch')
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
            input == null
              ? `Publish to ${params.topicID} expected head ${params.expectedHead ?? 'null'}, but the head is ${head ?? 'null'}`
              : 'Head mismatch',
          )
        }
      }

      counter++
      const sequenceID = formatSequenceID(counter)
      if (rotation == null && params.publishID != null) {
        publishRecords.set(JSON.stringify([params.topicID, params.publishID]), {
          senderDID: params.senderDID,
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
      const proof = validateRead({
        chainID: params.chainID,
        did: params.recipientDID,
        expect: params.expect,
      })
      const pending = deliveries.get(params.recipientDID) ?? []
      let start = 0
      if (params.from != null) {
        let end = pending.length
        while (start < end) {
          const middle = Math.floor((start + end) / 2)
          const sequenceID = pending[middle]
          if (sequenceID != null && sequenceID < params.from) start = middle + 1
          else end = middle
        }
      }
      const available = pending.slice(start).filter((sequenceID) => {
        const entry = entries.get(sequenceID)
        return (
          entry != null &&
          bindings.get(entry.topicID)?.chainID === params.chainID &&
          (bindings.get(entry.topicID)?.kind === 'rendezvous'
            ? proof.rendezvous || proof.epochProven
            : entry.nodeID != null &&
              proofNodes.get(params.chainID)?.get(params.recipientDID)?.has(entry.nodeID) === true)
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
        scannedThrough: formatSequenceID(counter),
        ...(available.length > params.limit ? { hasMore: true } : {}),
      }
    },

    async listPendingChains({ recipientDID }: ListPendingChainsParams): Promise<Array<string>> {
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

      const available = pending.slice(startIndex).filter((sequenceID) => {
        const entry = entries.get(sequenceID)
        return !params.unboundOnly || (entry != null && !bindings.has(entry.topicID))
      })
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
      const binding = bindings.get(params.topicID) ?? null
      if (params.requireBound !== undefined && binding?.chainID !== params.requireBound)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (
        params.expectedBinding !== undefined &&
        (binding?.chainID !== params.expectedBinding?.chainID ||
          binding?.kind !== params.expectedBinding?.kind)
      )
        throw new StaleViewError('Topic binding changed')
      if (params.liveHead != null && params.read != null)
        throw new InvalidStatementError('Conflicting read descriptors')
      const state = params.liveHead ?? params.read
      if (state != null && (binding == null || binding.chainID !== state.chainID))
        throw new StaleViewError('Topic binding changed')
      if (binding != null && state == null)
        throw new ProofRequiredError('Bound read requires authority')
      const proof =
        state == null
          ? null
          : validateRead({
              chainID: state.chainID,
              did: params.subscriberDID,
              expect: state.expect,
            })
      if (params.liveHead != null) {
        if (binding?.kind !== 'commit')
          throw new InvalidStatementError('Live head requires commit binding')
        if (!proof?.epochProven && !proof?.rendezvous)
          throw new ProofRequiredError('Missing read authority')
        return {
          messages: [],
          head:
            commitHeads.get(params.liveHead.chainID)?.get(params.liveHead.node) ??
            nodes.get(params.liveHead.chainID)?.get(params.liveHead.node)?.acceptedSeq ??
            null,
          oldest: null,
          gap: false,
        }
      }
      const read = params.read
      if (binding?.kind === 'rendezvous') {
        if (read?.node != null) throw new InvalidStatementError('Rendezvous has no node selector')
        if (!proof?.epochProven && !proof?.rendezvous)
          throw new ProofRequiredError('Missing rendezvous authority')
      } else if (binding != null) {
        if (
          !proof?.epochProven ||
          (read?.node != null &&
            !proofNodes.get(binding.chainID)?.get(params.subscriberDID)?.has(read.node))
        )
          throw new ProofRequiredError('Missing exact node authority')
      }
      if (!subscriptions.get(params.topicID)?.has(params.subscriberDID))
        throw new NotSubscribedError(
          `${params.subscriberDID} is not a subscriber of ${params.topicID}`,
        )
      const visible = (nodeID: string | null) =>
        binding == null ||
        binding.kind === 'rendezvous' ||
        (nodeID != null &&
          proofNodes.get(binding.chainID)?.get(params.subscriberDID)?.has(nodeID) === true &&
          (read?.node == null || read.node === nodeID))
      const log = (topicLogs.get(params.topicID) ?? []).filter((sequenceID) => {
        const entry = entries.get(sequenceID)
        return entry?.retain === 'log' && visible(entry.nodeID)
      })
      const removed =
        binding == null || binding.kind === 'rendezvous'
          ? (removedThrough.get(params.topicID) ?? null)
          : ([...(nodeRemovals.get(params.topicID) ?? [])]
              .filter(([nodeID]) => visible(nodeID))
              .map(([, position]) => position)
              .sort()
              .at(-1) ?? null)
      const selected = log.filter((sequenceID) => params.after == null || sequenceID > params.after)
      const messages = (params.limit == null ? selected : selected.slice(0, params.limit)).flatMap(
        (sequenceID) => {
          const entry = entries.get(sequenceID)
          return entry == null ? [] : [asStoredMessage(entry)]
        },
      )
      let head = heads.get(params.topicID) ?? null
      if (binding?.kind === 'commit')
        head =
          [...(commitHeads.get(binding.chainID) ?? [])]
            .filter(([nodeID]) => visible(nodeID))
            .map(([, position]) => position)
            .sort()
            .at(-1) ?? null
      else if (binding?.kind === 'member')
        head = [...log, ...(removed == null ? [] : [removed])].sort().at(-1) ?? null
      return {
        messages,
        head,
        oldest: log[0] ?? null,
        gap: removed != null && (params.after == null || removed > params.after),
      }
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

    async consumeQuota({ charges }: ConsumeQuotaParams): Promise<ConsumeQuotaResult> {
      assertQuotaCharges(charges)
      const now = wallNow()
      const updates = charges.map((charge) => {
        const previous = quotas.get(charge.scope)?.get(charge.key)
        const active = previous != null && Math.abs(now - previous.startedAt) < charge.windowMs
        return {
          charge,
          startedAt: active ? previous.startedAt : now,
          used: (active ? previous.used : 0) + charge.amount,
        }
      })
      const exceeded = updates.findIndex((update) => update.used > update.charge.limit)
      if (exceeded !== -1) return { exceeded }

      for (const { charge, startedAt, used } of updates) {
        const scope = quotas.get(charge.scope) ?? new Map()
        scope.set(charge.key, { startedAt, used })
        quotas.set(charge.scope, scope)
      }
      return { exceeded: null }
    },

    async purge(params: PurgeParams): Promise<Array<string>> {
      const now = wallNow()
      for (const [scope, counters] of quotas) {
        for (const [key, counter] of counters) {
          if (counter.startedAt <= now - QUOTA_RETENTION_MS) counters.delete(key)
        }
        if (counters.size === 0) quotas.delete(scope)
      }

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
      if (purgedIDs.length > 0) {
        await events.emit('purge', { sequenceIDs: purgedIDs })
      }
      return purgedIDs
    },

    async getDiscoveryOwner({ topicID }) {
      return discoveryOwners.get(topicID) ?? null
    },

    async subscribe(params: SubscribeParams): Promise<string> {
      if (
        params.requireBound !== undefined &&
        bindings.get(params.topicID)?.chainID !== params.requireBound
      )
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      assertBinding(params.topicID, params.chain)
      const owner = discoveryOwners.get(params.topicID)
      if (params.discovery != null && owner != null && owner !== params.subscriberDID) {
        throw new TopicDeniedError('Not authorized to subscribe to topic')
      }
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

      if (params.discovery === 'owner') {
        discoveryOwners.set(params.topicID, params.subscriberDID)
        for (const did of subscriptions.get(params.topicID)?.keys() ?? []) {
          if (did === params.subscriberDID) continue
          subscriptions.get(params.topicID)?.delete(did)
          const topics = subsByDID.get(did)
          topics?.delete(params.topicID)
          if (topics?.size === 0) subsByDID.delete(did)
        }
        for (const entry of entries.values()) {
          if (entry.topicID !== params.topicID) continue
          for (const did of [...entry.pendingFor]) {
            if (did !== params.subscriberDID) dropDelivery(did, entry.sequenceID)
          }
        }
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
