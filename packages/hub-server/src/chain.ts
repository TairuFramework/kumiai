import { normalizeDID } from '@kokuin/token'
import type { HubStatement, SignedHubStatement } from '@kumiai/hub-chain'
import {
  assertHubPublicKey,
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  HubChainErrors,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import type {
  BoundRead,
  ChainInfo,
  ChainNodeRecord,
  ChainNodeStatus,
  ChainProofRecord,
  ChainPublish,
  ChainView,
  GetChainParams,
  HubStore,
  TopicBinding,
  ViewExpectation,
} from '@kumiai/hub-protocol'
import {
  EpochKeyMismatchError,
  HubErrors,
  InvalidPayloadError,
  InvalidStatementError,
  liveTip,
  NodeUnknownError,
  pathHead,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import { equalBytes } from '@sozai/bytes'
import { fromB64U, toB64, toB64U } from '@sozai/codec'

import { type ChainCache, createChainCache } from './chain-cache.js'

export type CreateChainLayerParams = {
  store: HubStore
  cache?: ChainCache
  serverDID: string
  now(): number
  onProved(params: { did: string; chainID: string }): void
}
export type RegisterParams = { did: string; genesisKey: Uint8Array; genesis: Uint8Array }
export type BindParams = { did: string; chainID: string; tags: Array<string> }
export type ProveParams = { did: string; proof: Uint8Array }
export type ControlParams = { statement: Uint8Array }
export type ProofResult = { node: string | null; live: boolean; adoptedChild: string | null }
export type ChainInfoParams = GetChainParams & { did: string }
export type ChainInfoResult = {
  genesis: string
  controllerKey: string | null
  controllerSeq: number
  controllerIndex: number
  handovers: Array<string>
  nodes?: Array<ChainNodeStatus>
}
export type AuthorizePublishParams = {
  node?: string
  did: string
  topicID: string
  binding: TopicBinding | null
  publishID?: string
  expectedHead?: string | null
  retain?: 'log' | 'mailbox'
  rotation?: Uint8Array
  handover?: Uint8Array
  delegation?: Uint8Array
  proof?: Uint8Array
}
export type PublishAuthorization = { bound: false } | { bound: true; chain: ChainPublish }
export type ReadAction = 'subscribe' | 'topic/fetch' | 'liveHead' | 'receive/deliver'
export type ReadAuthorization =
  | { kind: 'unbound' }
  | { kind: 'denied' }
  | { kind: 'liveHead'; binding: TopicBinding; node: string; expect: ViewExpectation }
  | { kind: 'bound'; binding: TopicBinding; read: BoundRead }
export type AuthorizeReadParams = {
  requireBound?: string
  node?: string
  action: ReadAction
  did: string
  topicID: string
  binding?: TopicBinding | null
  proof?: Uint8Array
}
export type ChainLayer = {
  register(params: RegisterParams): Promise<{ chainID: string }>
  bind(params: BindParams): Promise<{ topicIDs: Array<string> }>
  prove(params: ProveParams): Promise<ProofResult>
  info(params: ChainInfoParams): Promise<ChainInfoResult>
  control(params: ControlParams): Promise<{ adopted: true }>
  authorizePublish(params: AuthorizePublishParams): Promise<PublishAuthorization>
  authorizeRead(params: AuthorizeReadParams): Promise<ReadAuthorization>
  findReplay(params: AuthorizePublishParams): Promise<string | null>
}

function statementOperation<TValue>(operation: () => TValue): TValue {
  try {
    return operation()
  } catch (cause) {
    if (HubChainErrors.isDirect(cause, 'HUB_STATEMENT_INVALID') || cause instanceof TypeError) {
      throw new InvalidStatementError('Invalid signed hub statement', { cause })
    }
    throw cause
  }
}

function decode(bytes: Uint8Array): { signed: SignedHubStatement; statement: HubStatement } {
  return statementOperation(() => {
    const signed = decodeSignedHubStatement(bytes)
    return { signed, statement: decodeHubStatement(signed.statement) }
  })
}

function canReadHeads(proof: ChainProofRecord | null): boolean {
  return proof != null && (proof.epochProven || proof.rendezvous)
}

type NodeStatusParams = { view: ChainView; nodeID: string; withHead: boolean }

function nodeStatus({ view, nodeID, withHead }: NodeStatusParams): ChainNodeStatus {
  const node = view.nodes.get(nodeID)
  return {
    nodeID,
    state: node?.state ?? null,
    adoptedChild: node?.adoptedChild ?? null,
    head: withHead && node !== undefined ? pathHead(view, nodeID) : null,
  }
}

export function createChainLayer({
  store,
  cache = createChainCache({ store }),
  serverDID,
  now,
  onProved,
}: CreateChainLayerParams): ChainLayer {
  async function getChain(chainID: string, nodes?: Array<string>): Promise<ChainInfo> {
    const info = await store.getChain({ chainID, ...(nodes === undefined ? {} : { nodes }) })
    if (info === null) throw new NodeUnknownError(`Unknown chain ${chainID}`)
    return info
  }

  async function getNodeStatuses({
    chainID,
    nodes,
    did,
  }: {
    chainID: string
    nodes: Array<string>
    did: string
  }): Promise<{ info: ChainInfo; nodes: Array<ChainNodeStatus> }> {
    const info = await getChain(chainID)
    const view = nodes.length === 0 ? null : await cache.view(chainID, info.chain.version)
    if (view !== null && view.chain.version !== info.chain.version) {
      const current = await getChain(chainID, nodes)
      const withHead = canReadHeads(await store.getProof({ chainID, did }))
      const statuses = current.nodes ?? []
      return {
        info: current,
        nodes: withHead ? statuses : statuses.map((node) => ({ ...node, head: null })),
      }
    }
    const withHead = canReadHeads(await store.getProof({ chainID, did }))
    return {
      info,
      nodes: view === null ? [] : nodes.map((nodeID) => nodeStatus({ view, nodeID, withHead })),
    }
  }

  async function assertChainExists(topicID: string, binding: TopicBinding | null): Promise<void> {
    if (binding !== null && (await store.getChainVersion({ chainID: binding.chainID })) === null) {
      throw new Error(`Missing chain row for bound topic ${topicID}`)
    }
  }

  async function resolveBinding(params: {
    topicID: string
    binding?: TopicBinding | null
    checkChain?: boolean
  }): Promise<TopicBinding | null> {
    const binding =
      params.binding === undefined ? await cache.binding(params.topicID) : params.binding
    if (params.checkChain !== false) await assertChainExists(params.topicID, binding)
    return binding
  }

  async function boundView(topicID: string, binding: TopicBinding): Promise<ChainView> {
    try {
      return await cache.view(binding.chainID)
    } catch (cause) {
      if (HubErrors.isDirect(cause, 'NODE_UNKNOWN')) {
        throw new Error(`Missing chain row for bound topic ${topicID}`, { cause })
      }
      throw cause
    }
  }

  async function getNode(chainID: string, nodeID: string): Promise<ChainNodeRecord> {
    const node = await store.getNode({ chainID, nodeID })
    if (node === null) throw new NodeUnknownError(nodeID)
    return node
  }

  async function prove({ did, proof }: ProveParams): Promise<ProofResult> {
    const { signed, statement } = decode(proof)
    if (statement.kind !== 'proof' && statement.kind !== 'rendezvousProof') {
      throw new InvalidStatementError('Expected a proof statement')
    }
    if (
      normalizeDID(statement.audience) !== normalizeDID(serverDID) ||
      normalizeDID(statement.requesterDID) !== normalizeDID(did) ||
      Math.abs(statement.issuedAt - now()) > 300
    ) {
      throw new InvalidStatementError('Invalid proof audience, requester or time')
    }
    const chainID = toB64U(statement.chainID)
    const info = await getChain(chainID)
    if (statement.kind === 'rendezvousProof') {
      statementOperation(() =>
        verifyHubStatement({
          signed,
          publicKey: info.chain.rendezvousKey,
          kind: 'rendezvousProof',
        }),
      )
      await store.recordRendezvousProof({ chainID, did })
      onProved({ did, chainID })
      return { node: null, live: true, adoptedChild: null }
    }
    const nodeID = toB64U(statement.node)
    const node = await getNode(chainID, nodeID)
    try {
      verifyHubStatement({ signed, publicKey: node.key, kind: 'proof' })
    } catch (cause) {
      if (HubChainErrors.isDirect(cause, 'HUB_STATEMENT_INVALID'))
        throw new EpochKeyMismatchError(nodeID, { cause })
      throw cause
    }
    const result = await store.recordProof({ chainID, did, nodeID })
    onProved({ did, chainID })
    return result
  }

  async function findReplay(params: AuthorizePublishParams): Promise<string | null> {
    const { did, binding, publishID } = params
    if (publishID === undefined || binding === null) return null
    const rotation = params.rotation
    if (rotation === undefined) return null
    const { chainID } = binding
    const accepted = await store.findAcceptedRotation({ chainID, publishID })
    if (accepted === null) return null
    await resolveBinding(params)
    if (
      binding.kind !== 'commit' ||
      accepted.rotation === null ||
      !equalBytes(accepted.rotation, rotation) ||
      accepted.committerDID !== did ||
      accepted.acceptedSeq === null ||
      accepted.parentID === null
    ) {
      throw new InvalidStatementError('Accepted rotation identity mismatch')
    }
    return accepted.acceptedSeq
  }

  async function authorizePublish(params: AuthorizePublishParams): Promise<PublishAuthorization> {
    const { did, topicID } = params
    const binding = await resolveBinding(params)
    if (params.node !== undefined && binding?.kind !== 'member')
      throw new InvalidStatementError('Node requires a member topic')
    if (binding === null) return { bound: false }
    const { chainID } = binding
    const rotation = params.rotation
    if (binding.kind !== 'commit') {
      const { handover, delegation, proof } = params
      if (rotation !== undefined || delegation !== undefined || handover !== undefined) {
        throw new InvalidStatementError('Rotation requires the commit topic')
      }
      if (binding.kind === 'member') {
        if (params.node === undefined)
          throw new InvalidStatementError('Member publication requires a node')
        if (proof !== undefined) await prove({ did, proof })
        return { bound: true, chain: { kind: 'member', chainID, nodeID: params.node } }
      }
      if (proof !== undefined) await prove({ did, proof })
      return { bound: true, chain: { kind: 'rendezvous', chainID } }
    }
    if (
      rotation === undefined ||
      params.publishID === undefined ||
      params.expectedHead === undefined ||
      (params.retain !== undefined && params.retain !== 'log')
    ) {
      throw new InvalidStatementError('Rotation requires publishID, expectedHead and log retention')
    }
    const decoded = decode(rotation)
    const statement = decoded.statement
    if (
      statement.kind !== 'rotation' ||
      statement.publishID !== params.publishID ||
      statement.expectedHead !== params.expectedHead
    ) {
      throw new InvalidStatementError('Rotation inputs do not match the publish')
    }
    const parentID = toB64U(statement.parent)
    const parent = await getNode(chainID, parentID)
    let signer = parent.key
    const delegation = params.delegation
    let delegated: Extract<HubStatement, { kind: 'delegation' }> | undefined
    if (delegation !== undefined) {
      delegated = statementOperation(() =>
        verifyHubStatement({
          signed: decode(delegation).signed,
          publicKey: parent.key,
          kind: 'delegation',
        }),
      )
      signer = delegated.delegateKey
    }
    statementOperation(() =>
      verifyHubStatement({ signed: decoded.signed, publicKey: signer, kind: 'rotation' }),
    )
    let delegationNonce: string | null = null
    if (delegated !== undefined) {
      const time = now()
      if (
        normalizeDID(delegated.requesterDID) !== normalizeDID(did) ||
        delegated.notAfter < time ||
        delegated.notAfter > time + 900 ||
        !equalBytes(delegated.chainID, statement.chainID) ||
        !equalBytes(delegated.parent, statement.parent)
      ) {
        throw new InvalidStatementError('Invalid delegation bindings or expiry')
      }
      delegationNonce = toB64U(delegated.nonce)
    }
    const nodeID = toB64U(
      deriveNodeID({ chainID: statement.chainID, publicKey: statement.childKey }),
    )
    if (
      normalizeDID(statement.committerDID) !== normalizeDID(did) ||
      toB64U(statement.chainID) !== chainID ||
      statement.commitTopic !== topicID ||
      statement.epoch !== parent.epoch + 1
    ) {
      throw new InvalidStatementError('Invalid rotation bindings')
    }
    const handover = params.handover
    let handoverKey: Uint8Array | null = null
    if ((statement.handover === null) !== (handover === undefined)) {
      throw new InvalidStatementError('Missing handover or digest')
    }
    if (handover !== undefined && statement.handover !== null) {
      const signed = decode(handover).signed
      if (!equalBytes(statement.handover, digestSignedHubStatement(signed))) {
        throw new InvalidStatementError('Handover digest mismatch')
      }
      const info = await getChain(chainID)
      let pathKey = info.chain.initialControllerKey
      let index = 1
      let cursor: ChainNodeRecord | null = parent
      let foundPathKey = false
      while (cursor !== null) {
        if (cursor.handover !== null) {
          index++
          if (!foundPathKey) {
            pathKey = cursor.handoverKey
            foundPathKey = true
          }
        }
        cursor = cursor.parentID === null ? null : await getNode(chainID, cursor.parentID)
      }
      if (pathKey === null)
        throw new InvalidStatementError('Uncontrolled chain cannot carry a handover')
      const next = statementOperation(() =>
        verifyHubStatement({ signed, publicKey: pathKey, kind: 'controllerHandover' }),
      )
      if (
        toB64U(next.chainID) !== chainID ||
        next.epoch !== parent.epoch ||
        next.index !== index ||
        index > 64
      ) {
        throw new InvalidStatementError('Invalid handover chain, epoch or index')
      }
      handoverKey = next.controllerKey
    }
    const proof = params.proof
    if (proof !== undefined) await prove({ did, proof })
    return {
      bound: true,
      chain: {
        kind: 'rotation',
        chainID,
        parentID,
        delegationNonce,
        child: {
          chainID,
          nodeID,
          parentID,
          epoch: statement.epoch,
          key: statement.childKey,
          committerDID: did,
          publishID: statement.publishID,
          acceptedSeq: null,
          rotation,
          delegation: delegation ?? null,
          handover: handover ?? null,
          handoverKey,
          state: 'live',
          adoptedChild: null,
        },
      },
    }
  }

  return {
    findReplay,
    async register({ genesisKey, genesis }: RegisterParams) {
      const statement = statementOperation(() => {
        assertHubPublicKey(genesisKey)
        return verifyHubStatement({
          signed: decode(genesis).signed,
          publicKey: genesisKey,
          kind: 'genesis',
        })
      })
      const chainBytes = deriveChainID(genesisKey)
      if (!equalBytes(chainBytes, statement.chainID))
        throw new InvalidStatementError('Genesis key does not derive chain ID')
      const chainID = toB64U(chainBytes)
      const rootID = toB64U(deriveNodeID({ chainID: chainBytes, publicKey: statement.rootKey }))
      await store.registerChain({
        chain: {
          chainID,
          genesis,
          genesisKey,
          rootID,
          rendezvousKey: statement.rendezvousKey,
          initialControllerKey: statement.initialControllerKey,
          controllerKey: statement.initialControllerKey,
          controllerSeq: 0,
          handoverCount: 0,
          version: 1,
          commitTopicID: deriveBoundTopicID({ chainID: chainBytes, tag: statement.commitTag }),
          rendezvousTopicID: deriveBoundTopicID({
            chainID: chainBytes,
            tag: statement.rendezvousTag,
          }),
        },
        root: {
          chainID,
          nodeID: rootID,
          parentID: null,
          epoch: statement.rootEpoch,
          key: statement.rootKey,
          committerDID: null,
          publishID: null,
          acceptedSeq: null,
          rotation: null,
          delegation: null,
          handover: null,
          handoverKey: null,
          state: 'live',
          adoptedChild: null,
        },
      })
      return { chainID }
    },
    async bind({ chainID, did, tags }: BindParams) {
      await getChain(chainID)
      const topicIDs = statementOperation(() =>
        tags.map((tag) => deriveBoundTopicID({ chainID: fromB64U(chainID), tag })),
      )
      await store.bindTopics({ chainID, did, topicIDs })
      return { topicIDs }
    },
    prove,
    async info({ chainID, nodes, did }) {
      const { info, nodes: statuses } =
        nodes === undefined
          ? { info: await getChain(chainID), nodes: undefined }
          : await getNodeStatuses({ chainID, nodes, did })
      return {
        genesis: toB64(info.chain.genesis),
        controllerKey: info.controllerKey === null ? null : toB64(info.controllerKey),
        controllerSeq: info.chain.controllerSeq,
        controllerIndex: info.handovers.length,
        handovers: info.handovers.map((bytes) => toB64(bytes)),
        ...(statuses === undefined ? {} : { nodes: statuses }),
      }
    },
    async control({ statement: bytes }) {
      const { statement, signed } = decode(bytes)
      if (statement.kind !== 'controllerAdoption')
        throw new InvalidStatementError('Expected controller adoption')
      const chainID = toB64U(statement.chainID)
      const info = await getChain(chainID)
      const controllerKey = info.controllerKey
      if (controllerKey === null) throw new InvalidStatementError('Uncontrolled chain')
      statementOperation(() =>
        verifyHubStatement({ signed, publicKey: controllerKey, kind: 'controllerAdoption' }),
      )
      await store.adoptByController({
        chainID,
        parentID: toB64U(statement.parent),
        childID: toB64U(statement.child),
        seq: statement.seq,
        controllerKey,
      })
      return { adopted: true }
    },
    authorizePublish,
    async authorizeRead(params) {
      const { did, action } = params
      const binding = await resolveBinding({
        topicID: params.topicID,
        binding: params.binding,
        checkChain: false,
      })
      if (params.requireBound !== undefined && binding?.chainID !== params.requireBound)
        throw new TopicNotBoundError('Topic is not bound to the expected chain')
      if (action === 'liveHead' && binding?.kind !== 'commit') {
        throw new InvalidPayloadError('Live head requires the commit topic')
      }
      if (binding === null) {
        if (params.node != null)
          throw new InvalidPayloadError('Node selection requires a bound topic')
        return { kind: 'unbound' }
      }
      if (params.node != null && (binding.kind === 'rendezvous' || action === 'liveHead'))
        throw new InvalidPayloadError('Node selection requires a member or commit read')
      const proof = params.proof
      if (proof !== undefined) await prove({ did, proof })
      const chainID = binding.chainID
      const recorded = await store.getProof({ chainID, did })
      const version = await store.getChainVersion({ chainID })
      if (version == null) await assertChainExists(params.topicID, binding)
      if (recorded == null || version == null) return { kind: 'denied' }
      const hasProof = recorded.epochProven || recorded.rendezvous
      const expect = { version, proof: { did, revision: recorded.revision } }
      if (action === 'liveHead') {
        if (!hasProof) return { kind: 'denied' }
        const view = await boundView(params.topicID, binding)
        return {
          kind: 'liveHead',
          binding,
          node: liveTip(view),
          expect: { ...expect, version: view.chain.version },
        }
      }
      if (binding.kind === 'rendezvous' ? !hasProof : !recorded.epochProven)
        return { kind: 'denied' }
      return {
        kind: 'bound',
        binding,
        read: { chainID, expect, ...(params.node == null ? {} : { node: params.node }) },
      }
    },
  }
}
