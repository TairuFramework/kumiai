import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  HeadMismatchError,
  InvalidStatementError,
  NodeUnknownError,
  ProofRequiredError,
  SupersededError,
  TopicNotBoundError,
} from '@kumiai/hub-protocol'
import type {
  HubBaseReceiveParams,
  HubBaseSubscribeParams,
  HubChainCapability,
  HubChainInfo,
  HubFetchTopicParams,
  HubPublishParams,
  HubReceiveSubscription,
  LogHub,
} from '@kumiai/hub-tunnel'
import { FakeHub, type FakeHubOptions } from '@kumiai/rpc-testing'
import { fromB64, toB64U } from '@sozai/codec'

export class ScriptedRecoveryHub extends FakeHub {
  #topics: { commit: string; rendezvous: string } | undefined
  #positions = new Map<string, Array<string>>()
  #parents = new Map<string, { parent: string; committer: string }>()
  #adopted = new Map<string, string>()
  #genesisKey: Uint8Array
  #genesis: Uint8Array | undefined
  #keys = new Map<string, Uint8Array>()
  #epochs = new Map<string, number>()
  #nonces = new Set<string>()
  #accepted = new Map<string, { rotation: Uint8Array; senderDID: string; sequenceID: string }>()
  #heads = new Map<string, string | null>()
  #bindings = new Map<string, string>()
  #proofs = new Map<string, Set<string>>()
  #rendezvous = new Set<string>()
  #nodes = new WeakMap<Uint8Array, string>()
  #transitions = new WeakMap<Uint8Array, NonNullable<HubPublishParams['transition']>>()
  chain: HubChainCapability

  constructor(genesisKey: Uint8Array, options: FakeHubOptions = {}) {
    super(options)
    this.#genesisKey = genesisKey.slice()
    this.chain = {
      audience: 'scripted-hub',
      register: async ({ genesisKey, genesis }) => {
        if (toB64U(genesisKey) !== toB64U(this.#genesisKey)) throw new Error('Wrong genesis key')
        const value = verifyHubStatement({
          signed: decodeSignedHubStatement(genesis),
          publicKey: genesisKey,
          kind: 'genesis',
        })
        const chainID = toB64U(deriveChainID(genesisKey))
        if (toB64U(value.chainID) !== chainID) throw new Error('Wrong genesis chain')
        if (this.#genesis != null && toB64U(this.#genesis) !== toB64U(genesis))
          throw new Error('Conflicting genesis')
        this.#genesis = genesis.slice()
        const root = toB64U(deriveNodeID({ chainID: value.chainID, publicKey: value.rootKey }))
        this.#keys.set(root, value.rootKey)
        this.#epochs.set(root, value.rootEpoch)
        this.#heads.set(root, null)
        for (const tag of [value.commitTag, value.rendezvousTag])
          this.#bindings.set(deriveBoundTopicID({ chainID: value.chainID, tag }), chainID)
        this.#topics = {
          commit: deriveBoundTopicID({ chainID: value.chainID, tag: value.commitTag }),
          rendezvous: deriveBoundTopicID({ chainID: value.chainID, tag: value.rendezvousTag }),
        }
        return { chainID }
      },
      info: async ({ chainID, nodes }) => this.infoFor({ chainID, nodes }),
      prove: async ({ proof }) => {
        const statement = this.#prove(proof)
        if (statement.kind !== 'proof') throw new Error('Expected epoch proof')
        const node = toB64U(statement.node)
        return {
          node,
          live: this.#state(node) === 'live',
          adoptedChild: this.#adopted.get(node) ?? null,
        }
      },
      bind: async () => {
        throw new Error('Binding requires a device connection')
      },
      control: async () => {
        throw new Error('Controllerless fixture')
      },
    }
  }

  connection(did: string): LogHub {
    const owner = this
    let previous: HubChainCapability | undefined
    let capability: HubChainCapability | undefined
    return {
      get chain() {
        const chain = owner.chain
        if (chain == null) return undefined
        if (previous !== chain) {
          previous = chain
          capability = {
            audience: chain.audience,
            register: (params) => chain.register(params),
            info: async (params) => {
              const info = await chain.info(params)
              if (owner.#proofs.has(did) || owner.#rendezvous.has(did)) return info
              return {
                ...info,
                ...(info.nodes == null
                  ? {}
                  : { nodes: info.nodes.map((node) => ({ ...node, head: null })) }),
              }
            },
            control: (params) => chain.control(params),
            prove: async (params) => {
              const value = decodeHubStatement(decodeSignedHubStatement(params.proof).statement)
              if (value.kind !== 'proof' || value.requesterDID !== did)
                throw new Error('Wrong requester')
              return chain.prove(params)
            },
            bind: async ({ chainID, tags }) => {
              if (chainID !== owner.chainID()) throw new NodeUnknownError()
              if (
                ![...(owner.#proofs.get(did) ?? [])].some((node) => owner.#state(node) === 'live')
              )
                throw new ProofRequiredError()
              const topicIDs = tags.map((tag) =>
                deriveBoundTopicID({ chainID: deriveChainID(owner.#genesisKey), tag }),
              )
              for (const topicID of topicIDs) owner.#bindings.set(topicID, chainID)
              return { topicIDs }
            },
          }
        }
        return capability
      },
      info: () => owner.info(),
      subscribe: (params) => {
        if (params.subscriberDID !== did) throw new Error('Wrong subscriber')
        return owner.subscribe(params)
      },
      unsubscribe: (params) => owner.unsubscribe(params),
      publish: (params) => {
        if (params.senderDID !== did) throw new Error('Wrong sender')
        return owner.publish(params)
      },
      fetchTopic: (params) => {
        if (params.subscriberDID !== did) throw new Error('Wrong subscriber')
        return owner.fetchTopic(params)
      },
      receive: (params) => owner.receive(params),
    }
  }

  async authorizePublication(params: HubPublishParams) {
    if (this.#acceptedReplay(params) != null) return
    const delegated = params.transition?.delegation != null
    if (!delegated) return this.#authorize({ ...params, did: params.senderDID })
    if (params.proof != null) {
      const proof = this.#prove(fromB64(await params.proof()))
      if (proof.requesterDID !== params.senderDID) throw new ProofRequiredError()
    }
    if (!this.#rendezvous.has(params.senderDID)) throw new ProofRequiredError()
    this.validateTransition(params)
  }

  receive(params: HubBaseReceiveParams): HubReceiveSubscription {
    const subscription = super.receive(params)
    const owner = this
    return {
      ...subscription,
      async *[Symbol.asyncIterator]() {
        for await (const message of subscription) {
          const nodeID = owner.#nodes.get(message.payload)
          if (nodeID == null) yield message
          else if (owner.#proofs.get(params.subscriberDID)?.has(nodeID))
            yield { ...message, nodeID, transition: owner.#transitions.get(message.payload) }
        }
      },
    }
  }

  #state(nodeID: string): 'live' | 'superseded' | 'dead' | null {
    if (!this.#keys.has(nodeID)) return null
    let child = nodeID
    let edge = this.#parents.get(child)
    while (edge != null) {
      const adopted = this.#adopted.get(edge.parent)
      if (adopted != null && adopted !== child) return 'dead'
      child = edge.parent
      edge = this.#parents.get(child)
    }
    return this.#adopted.has(nodeID) ? 'superseded' : 'live'
  }

  chainID() {
    return toB64U(deriveChainID(this.#genesisKey))
  }

  infoFor({ chainID, nodes }: { chainID: string; nodes?: Array<string> }): HubChainInfo {
    if (this.#genesis == null || chainID !== this.chainID()) throw new NodeUnknownError()
    return {
      genesis: this.#genesis.slice(),
      controllerKey: null,
      controllerSeq: 0,
      controllerIndex: 0,
      handovers: [],
      ...(nodes == null
        ? {}
        : {
            nodes: nodes.map((nodeID) => ({
              nodeID,
              state: this.#state(nodeID),
              adoptedChild: this.#adopted.get(nodeID) ?? null,
              head: this.#heads.get(nodeID) ?? null,
            })),
          }),
    }
  }

  #prove(proof: Uint8Array) {
    if (this.#genesis == null) throw new NodeUnknownError()
    const signed = decodeSignedHubStatement(proof)
    const value = decodeHubStatement(signed.statement)
    if (value.kind !== 'proof' && value.kind !== 'rendezvousProof')
      throw new Error('Expected proof')
    if (
      value.audience !== this.chain.audience ||
      toB64U(value.chainID) !== this.chainID() ||
      Math.abs(value.issuedAt - Math.floor(Date.now() / 1000)) > 300
    )
      throw new Error('Invalid proof context')
    if (value.kind === 'rendezvousProof') {
      const genesis = decodeHubStatement(decodeSignedHubStatement(this.#genesis).statement)
      if (genesis.kind !== 'genesis') throw new Error('Missing genesis')
      verifyHubStatement({ signed, publicKey: genesis.rendezvousKey, kind: 'rendezvousProof' })
      this.#rendezvous.add(value.requesterDID)
    } else {
      const nodeID = toB64U(value.node)
      const key = this.#keys.get(nodeID)
      if (key == null) throw new NodeUnknownError()
      verifyHubStatement({ signed, publicKey: key, kind: 'proof' })
      const nodes = this.#proofs.get(value.requesterDID) ?? new Set<string>()
      const edge = this.#parents.get(nodeID)
      if (
        edge != null &&
        edge.committer !== value.requesterDID &&
        nodes.has(edge.parent) &&
        this.#state(nodeID) === 'live'
      )
        this.#adopted.set(edge.parent, nodeID)
      nodes.add(nodeID)
      this.#proofs.set(value.requesterDID, nodes)
    }
    return value
  }

  async #authorize(params: {
    topicID: string
    did: string
    node?: string
    requireBound?: string
    proof?: () => Promise<string>
  }) {
    const binding = this.#bindings.get(params.topicID)
    if (params.requireBound != null && binding !== params.requireBound)
      throw new TopicNotBoundError()
    if (params.proof != null) {
      const proof = this.#prove(fromB64(await params.proof()))
      if (proof.requesterDID !== params.did) throw new Error('Wrong proof requester')
    }
    if (binding == null) {
      if (params.node != null) throw new TopicNotBoundError()
      return
    }
    const genesis =
      this.#genesis == null
        ? null
        : decodeHubStatement(decodeSignedHubStatement(this.#genesis).statement)
    if (genesis?.kind !== 'genesis') throw new NodeUnknownError()
    const rendezvous = deriveBoundTopicID({ chainID: genesis.chainID, tag: genesis.rendezvousTag })
    if (params.topicID === rendezvous) {
      if (!this.#rendezvous.has(params.did)) throw new ProofRequiredError()
      return
    }
    const nodes = this.#proofs.get(params.did)
    if (nodes == null || nodes.size === 0 || (params.node != null && !nodes.has(params.node)))
      throw new ProofRequiredError()
  }

  async subscribe(params: HubBaseSubscribeParams) {
    params.ownerSignal?.throwIfAborted()
    await this.#authorize({ ...params, did: params.subscriberDID })
    const { proof: _, requireBound: __, ...plain } = params
    await super.subscribe(plain)
  }

  async fetchTopic(params: HubFetchTopicParams) {
    await this.#authorize({ ...params, did: params.subscriberDID })
    if (params.liveHead === true || (params.bound === true && !this.#bindings.has(params.topicID)))
      throw new TopicNotBoundError()
    const { proof: _, requireBound: __, node: ___, bound: ____, liveHead: _____, ...plain } = params
    const member = this.#bindings.has(params.topicID) && params.topicID !== this.#topics?.rendezvous
    if (!member) return super.fetchTopic(plain)
    const { limit, ...unlimited } = plain
    const result = await super.fetchTopic(unlimited)
    const nodes =
      params.node == null ? [...(this.#proofs.get(params.subscriberDID) ?? [])] : [params.node]
    const positions = nodes
      .flatMap((node) => this.#positions.get(JSON.stringify([params.topicID, node])) ?? [])
      .sort()
    const retained = positions.filter(
      (position) => result.oldest != null && position >= result.oldest,
    )
    const selected = result.messages.filter((message) =>
      nodes.includes(this.#nodes.get(message.payload) ?? ''),
    )
    return {
      head: positions.at(-1) ?? null,
      oldest: retained[0] ?? null,
      gap:
        result.gap &&
        positions.some(
          (position) =>
            (result.oldest == null || position < result.oldest) &&
            (params.after == null || position > params.after),
        ),
      messages: (limit == null ? selected : selected.slice(0, limit)).map((message) => ({
        ...message,
        nodeID: this.#nodes.get(message.payload),
        transition: this.#transitions.get(message.payload),
      })),
    }
  }

  #acceptedReplay(params: HubPublishParams): string | null {
    if (params.topicID === this.#topics?.commit && params.node !== undefined)
      throw new InvalidStatementError('Node requires a member topic')
    const accepted = params.publishID == null ? null : this.#accepted.get(params.publishID)
    if (accepted == null) return null
    if (
      params.topicID !== this.#topics?.commit ||
      params.senderDID !== accepted.senderDID ||
      params.transition == null ||
      toB64U(params.transition.rotation) !== toB64U(accepted.rotation)
    )
      throw new InvalidStatementError('Accepted rotation identity mismatch')
    return accepted.sequenceID
  }

  validateTransition(params: HubPublishParams) {
    if (params.transition == null || params.topicID !== this.#topics?.commit)
      throw new InvalidStatementError()
    const signed = decodeSignedHubStatement(params.transition.rotation)
    const value = decodeHubStatement(signed.statement)
    if (value.kind !== 'rotation') throw new InvalidStatementError('Missing rotation')
    if (this.#acceptedReplay(params) != null) return value
    if (
      params.node != null ||
      params.publishID == null ||
      params.expectedHead === undefined ||
      (params.retain != null && params.retain !== 'log') ||
      params.transition.handover != null ||
      value.handover != null
    )
      throw new InvalidStatementError('Unsupported rotation inputs')
    const parent = this.#keys.get(toB64U(value.parent))
    if (parent == null) throw new NodeUnknownError()
    let signer = parent
    let nonce: string | undefined
    if (params.transition.delegation != null) {
      const delegation = verifyHubStatement({
        signed: decodeSignedHubStatement(params.transition.delegation),
        publicKey: parent,
        kind: 'delegation',
      })
      if (
        toB64U(delegation.parent) !== toB64U(value.parent) ||
        delegation.requesterDID !== params.senderDID ||
        toB64U(delegation.chainID) !== this.chainID() ||
        delegation.notAfter < Math.floor(Date.now() / 1000) ||
        delegation.notAfter > Math.floor(Date.now() / 1000) + 900
      )
        throw new InvalidStatementError('Invalid delegation bindings or expiry')
      signer = delegation.delegateKey
      nonce = toB64U(delegation.nonce)
    }
    verifyHubStatement({ signed, publicKey: signer, kind: 'rotation' })
    if (
      toB64U(value.chainID) !== this.chainID() ||
      value.commitTopic !== params.topicID ||
      value.committerDID !== params.senderDID ||
      value.expectedHead !== (params.expectedHead ?? null) ||
      value.publishID !== params.publishID ||
      value.epoch !== (this.#epochs.get(toB64U(value.parent)) ?? -1) + 1
    )
      throw new InvalidStatementError('Wrong rotation transcript')
    const parentID = toB64U(value.parent)
    if (this.#state(parentID) !== 'live') throw new SupersededError()
    if (nonce == null && !this.#proofs.get(params.senderDID)?.has(parentID))
      throw new ProofRequiredError()
    if (this.#keys.has(toB64U(deriveNodeID({ chainID: value.chainID, publicKey: value.childKey }))))
      throw new InvalidStatementError('Duplicate child key')
    if ((this.#heads.get(parentID) ?? null) !== params.expectedHead)
      throw new HeadMismatchError('Head mismatch')
    if (nonce != null && this.#nonces.has(nonce))
      throw new InvalidStatementError('Spent delegation nonce')
    return value
  }

  acceptScriptedTransition(params: HubPublishParams, sequenceID: string) {
    if (this.#acceptedReplay(params) != null) return
    const transition = params.transition
    if (transition == null) throw new InvalidStatementError()
    const value = this.validateTransition(params)
    const child = toB64U(deriveNodeID({ chainID: value.chainID, publicKey: value.childKey }))
    this.#keys.set(child, value.childKey)
    this.#epochs.set(child, value.epoch)
    if (params.transition?.delegation != null) {
      const delegation = decodeHubStatement(
        decodeSignedHubStatement(params.transition.delegation).statement,
      )
      if (delegation.kind !== 'delegation') throw new InvalidStatementError()
      this.#nonces.add(toB64U(delegation.nonce))
    }
    this.#accepted.set(value.publishID, {
      rotation: transition.rotation.slice(),
      senderDID: params.senderDID,
      sequenceID,
    })
    this.#parents.set(child, { parent: toB64U(value.parent), committer: params.senderDID })
    this.#heads.set(toB64U(value.parent), sequenceID)
    this.#heads.set(child, sequenceID)
    this.#nodes.set(params.payload, toB64U(value.parent))
    if (params.transition != null)
      this.#transitions.set(params.payload, structuredClone(params.transition))
  }

  async publish(params: HubPublishParams) {
    const replay = this.#acceptedReplay(params)
    if (replay != null) return { sequenceID: replay }
    await this.authorizePublication(params)
    const accepted = this.#acceptedReplay(params)
    if (accepted != null) return { sequenceID: accepted }
    const rotation = params.transition == null ? null : this.validateTransition(params)
    if (params.topicID === this.#topics?.commit && rotation == null)
      throw new InvalidStatementError()
    if (params.topicID === this.#topics?.rendezvous && params.node != null)
      throw new InvalidStatementError()
    if (
      this.#bindings.has(params.topicID) &&
      params.topicID !== this.#topics?.rendezvous &&
      rotation == null &&
      params.node == null
    )
      throw new ProofRequiredError()
    if (rotation == null && params.node != null && this.#state(params.node) !== 'live')
      throw new SupersededError()
    const node = rotation == null ? params.node : toB64U(rotation.parent)
    if (node != null) this.#nodes.set(params.payload, node)
    if (params.transition != null)
      this.#transitions.set(params.payload, structuredClone(params.transition))
    const { proof: _, node: __, transition: ___, expectedHead, ...plain } = params
    const publication = super.publish(
      rotation == null && expectedHead !== undefined ? { ...plain, expectedHead } : plain,
    )
    if (rotation != null) {
      const sequenceID = this.head(params.topicID)
      if (sequenceID == null) throw new Error('Missing accepted rotation position')
      this.acceptScriptedTransition(params, sequenceID)
    }
    const result = await publication
    if (node != null && params.retain === 'log') {
      const key = JSON.stringify([params.topicID, node])
      const positions = this.#positions.get(key) ?? []
      if (!positions.includes(result.sequenceID)) positions.push(result.sequenceID)
      this.#positions.set(key, positions)
    }
    return result
  }
}
