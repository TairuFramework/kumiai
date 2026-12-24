import { equalBytes } from '@sozai/bytes'
import { toB64U } from '@sozai/codec'
import { defaultProposalTypes, isDefaultProposal, nodeTypes, type ProposalWithSender } from 'ts-mls'

import { leafAt } from './lifecycle.js'
import { nativeState } from './native-state.js'
import type { EngineState } from './state.js'
import { stateRemoved } from './state-access.js'

export type LeafChanges = {
  removed: ReadonlyArray<number>
  added: ReadonlyArray<number>
  rejoined: ReadonlyArray<number>
  rekeyed: ReadonlyArray<number>
}

export type LeafTransition = {
  groupID: string
  fromEpoch: bigint
  fromTreeHash: string
  toEpoch: bigint
  changes: LeafChanges
}

type ProposedChanges = Omit<LeafChanges, 'rekeyed'>

const PROPOSED_CHANGES = new WeakMap<EngineState, ProposedChanges>()

export type RecordLeafChangesParams = {
  before: EngineState
  after: EngineState
  proposals: Array<ProposalWithSender>
  external: boolean
}

export function recordLeafChanges({
  before,
  after,
  proposals,
  external,
}: RecordLeafChangesParams): void {
  const occupied = new Set(
    nativeState(before).ratchetTree.flatMap((node, index) =>
      node?.nodeType === nodeTypes.leaf ? [index / 2] : [],
    ),
  )
  const fillFirstBlank = (): number => {
    let index = 0
    while (occupied.has(index)) index++
    occupied.add(index)
    return index
  }
  const removed: Array<number> = []
  let addCount = 0
  for (const { proposal } of proposals) {
    if (!isDefaultProposal(proposal)) continue
    if (proposal.proposalType === defaultProposalTypes.remove) {
      occupied.delete(proposal.remove.removed)
      removed.push(proposal.remove.removed)
    }
    if (proposal.proposalType === defaultProposalTypes.add) addCount++
  }
  PROPOSED_CHANGES.set(after, {
    removed,
    added: Array.from({ length: addCount }, fillFirstBlank),
    rejoined: external ? [fillFirstBlank()] : [],
  })
}

function sorted(indices: Iterable<number>): ReadonlyArray<number> {
  return Object.freeze([...new Set(indices)].sort((a, b) => a - b))
}

export type LeafTransitionParams = {
  groupID: string
  before: EngineState
  after: EngineState
}

export function leafTransition({
  groupID,
  before,
  after,
}: LeafTransitionParams): LeafTransition | null {
  const proposed = PROPOSED_CHANGES.get(after)
  if (proposed == null) return null
  const source = nativeState(before)
  const target = nativeState(after)
  const fromEpoch = source.groupContext.epoch
  const toEpoch = fromEpoch + 1n
  if (target.groupContext.epoch !== toEpoch && !stateRemoved(after)) return null
  const replaced = new Set([...proposed.removed, ...proposed.added, ...proposed.rejoined])
  const rekeyed = target.ratchetTree.flatMap((node, position) => {
    const index = position / 2
    if (node?.nodeType !== nodeTypes.leaf || replaced.has(index)) return []
    const previous = leafAt(source.ratchetTree, index)
    return previous != null && equalBytes(previous.signaturePublicKey, node.leaf.signaturePublicKey)
      ? []
      : [index]
  })
  return Object.freeze({
    groupID,
    fromEpoch,
    fromTreeHash: toB64U(source.groupContext.treeHash),
    toEpoch,
    changes: Object.freeze({
      removed: sorted(proposed.removed),
      added: sorted(proposed.added),
      rejoined: sorted(proposed.rejoined),
      rekeyed: sorted(rekeyed),
    }),
  })
}
