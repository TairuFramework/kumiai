import { InvalidStatementError, NodeUnknownError, SupersededError } from './errors.js'
import type { ChainNodeRecord, ChainProofRecord, ChainRecord } from './types.js'

export type ChainView = {
  chain: ChainRecord
  nodes: Map<string, ChainNodeRecord>
  commitHeadByNode: Map<string, string>
}

export function pathTo(view: ChainView, nodeID: string): Array<ChainNodeRecord> {
  const path: Array<ChainNodeRecord> = []
  let currentID: string | null = nodeID

  while (currentID !== null) {
    const node = view.nodes.get(currentID)
    if (node == null) throw new NodeUnknownError(`Unknown node: ${currentID}`)

    path.push(node)
    currentID = node.parentID
  }

  return path.reverse()
}

export function pathHead(view: ChainView, nodeID: string): string | null {
  const node = view.nodes.get(nodeID)
  if (node == null) throw new NodeUnknownError(`Unknown node: ${nodeID}`)

  return view.commitHeadByNode.get(nodeID) ?? node.acceptedSeq
}

export type PathControllerResult = {
  key: Uint8Array | null
  nextIndex: number
}

export function pathController(view: ChainView, nodeID: string): PathControllerResult {
  let key = view.chain.initialControllerKey
  let nextIndex = 1

  for (const node of pathTo(view, nodeID)) {
    if (node.handover !== null) {
      key = node.handoverKey
      nextIndex += 1
    }
  }

  return { key, nextIndex }
}

export type PlanAdoptionResult = {
  superseded: string
  dead: Array<string>
}

export function planAdoption(view: ChainView, childID: string): PlanAdoptionResult {
  const child = view.nodes.get(childID)
  if (child == null) throw new NodeUnknownError(`Unknown node: ${childID}`)

  const parent = child.parentID === null ? undefined : view.nodes.get(child.parentID)
  if (parent == null) throw new NodeUnknownError(`Unknown parent of node: ${childID}`)
  if (parent.state !== 'live') throw new SupersededError(`Parent is not live: ${parent.nodeID}`)

  const childrenByParent = new Map<string, Array<string>>()

  for (const node of view.nodes.values()) {
    if (node.parentID === null) continue

    const children = childrenByParent.get(node.parentID) ?? []
    children.push(node.nodeID)
    childrenByParent.set(node.parentID, children)
  }

  const dead = (childrenByParent.get(parent.nodeID) ?? []).filter((nodeID) => nodeID !== childID)

  for (const nodeID of dead) {
    dead.push(...(childrenByParent.get(nodeID) ?? []))
  }

  return { superseded: parent.nodeID, dead }
}

export type IsWitnessParams = {
  provenNodes: Set<string>
  child: ChainNodeRecord
  did: string
}

export function isWitness({ provenNodes, child, did }: IsWitnessParams): boolean {
  return child.parentID !== null && child.committerDID !== did && provenNodes.has(child.parentID)
}

export type ReadScopeNode = { nodeID: string; through: string | null }

export type ReadScope = {
  chainID: string
  node: string
  floorEpoch: number
  path: Array<ReadScopeNode>
}

export type FrameClass = 'write' | 'hold' | 'drop'

export type ClassifyFrameParams = {
  view: ChainView
  scope: ReadScope
  frame: { nodeID: string; sequenceID: string }
}

export function readScope(view: ChainView, proof: ChainProofRecord): ReadScope | null {
  if (proof.latestNode === null) return null

  const first = proof.firstNode === null ? undefined : view.nodes.get(proof.firstNode)
  if (first == null) throw new NodeUnknownError(`Unknown node: ${proof.firstNode}`)

  const path = pathTo(view, proof.latestNode).filter((node) => node.epoch >= first.epoch)

  return {
    chainID: proof.chainID,
    node: proof.latestNode,
    floorEpoch: first.epoch,
    path: path.map((node, index) => {
      const next = path[index + 1]
      if (next?.acceptedSeq === null) {
        throw new InvalidStatementError(`Missing accepted sequence for node: ${next.nodeID}`)
      }

      return { nodeID: node.nodeID, through: next?.acceptedSeq ?? null }
    }),
  }
}

export function classifyFrame({ view, scope, frame }: ClassifyFrameParams): FrameClass {
  const node = view.nodes.get(frame.nodeID)
  if (node == null) throw new NodeUnknownError(`Unknown node: ${frame.nodeID}`)
  if (node.epoch < scope.floorEpoch) return 'drop'

  const pathNode = scope.path.find((entry) => entry.nodeID === frame.nodeID)
  if (pathNode != null && (pathNode.through === null || frame.sequenceID <= pathNode.through)) {
    return 'write'
  }

  if (
    pathTo(view, frame.nodeID).some(
      (entry) => entry.nodeID === scope.node && entry.nodeID !== frame.nodeID,
    )
  ) {
    return 'hold'
  }

  return 'drop'
}

export type IsFrameVisibleParams = {
  view?: ChainView
  scope: ReadScope
  frame: { nodeID: string; sequenceID: string }
}

export function isFrameVisible({ view, scope, frame }: IsFrameVisibleParams): boolean {
  if (view != null) return classifyFrame({ view, scope, frame }) === 'write'
  const pathNode = scope.path.find((entry) => entry.nodeID === frame.nodeID)
  return pathNode != null && (pathNode.through === null || frame.sequenceID <= pathNode.through)
}

export function liveTip(view: ChainView): string {
  let nodeID = view.chain.rootID

  while (true) {
    const node = view.nodes.get(nodeID)
    if (node == null) throw new NodeUnknownError(`Unknown node: ${nodeID}`)
    if (node.adoptedChild === null) return nodeID

    nodeID = node.adoptedChild
  }
}
