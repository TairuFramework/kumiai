import { NodeUnknownError, SupersededError } from './errors.js'
import type { ChainNodeRecord, ChainRecord } from './types.js'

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

export function liveTip(view: ChainView): string {
  let nodeID = view.chain.rootID

  while (true) {
    const node = view.nodes.get(nodeID)
    if (node == null) throw new NodeUnknownError(`Unknown node: ${nodeID}`)
    if (node.adoptedChild === null) return nodeID

    nodeID = node.adoptedChild
  }
}
