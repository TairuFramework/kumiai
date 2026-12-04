import {
  type IncomingMessageCallback,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  nodeTypes,
} from 'ts-mls'

import type { ClientState } from '../codec.js'
import type { IncomingChange, IncomingProposal, PendingProposal, ProposalSender } from '../types.js'
import { toPendingProposals } from './proposals.js'
import { type TreeView, treeView } from './tree.js'

export type ProposalFacts =
  | { kind: 'add'; leaf: LeafNode; sender: ProposalSender }
  | {
      kind: 'update'
      leafIndex: number
      leaf: LeafNode
      predecessor: LeafNode | null
      sender: ProposalSender
    }
  | PendingProposal

export type IncomingFacts = (
  | { kind: 'commit'; committer: ProposalSender | null; proposals: Array<ProposalFacts> }
  | { kind: 'proposal'; proposal: ProposalFacts }
) & { candidate: TreeView }

export function incomingFacts(state: ClientState, change: unknown): IncomingFacts {
  const incoming = change as Parameters<IncomingMessageCallback>[0]
  const committer: ProposalSender | null =
    incoming.kind === 'commit' && incoming.senderLeafIndex != null
      ? { kind: 'member', leafIndex: incoming.senderLeafIndex }
      : null
  const tree = state.ratchetTree.slice()
  const proposals = (incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal]).map(
    (entry): ProposalFacts => {
      const { proposal, senderLeafIndex } = entry
      const sender: ProposalSender =
        senderLeafIndex == null
          ? { kind: 'nonMember' }
          : { kind: 'member', leafIndex: senderLeafIndex }
      if (isDefaultProposal(proposal)) {
        if (proposal.proposalType === 1) {
          const leaf = proposal.add.keyPackage.leafNode
          if (tree.length % 2 === 1) tree.push(undefined)
          tree.push({ nodeType: nodeTypes.leaf, leaf })
          return { kind: 'add', leaf, sender }
        }
        if (proposal.proposalType === 2) {
          const leafIndex =
            sender.kind === 'member'
              ? sender.leafIndex
              : committer?.kind === 'member'
                ? committer.leafIndex
                : undefined
          if (leafIndex == null) throw new Error('Update has no member sender')
          const node = state.ratchetTree[leafIndex * 2]
          const leaf = proposal.update.leafNode
          tree[leafIndex * 2] = { nodeType: nodeTypes.leaf, leaf }
          return {
            kind: 'update',
            leafIndex,
            leaf,
            predecessor: node?.nodeType === nodeTypes.leaf ? node.leaf : null,
            sender,
          }
        }
        if (proposal.proposalType === 3) tree[proposal.remove.removed * 2] = undefined
      }
      const pending = toPendingProposals({ entry })[0]
      if (pending == null) throw new Error('Missing proposal')
      return pending
    },
  )
  // Defer the view until gates have validated credential kinds.
  const snapshot = { ...state, ratchetTree: structuredClone(tree) }
  let view: TreeView | undefined
  const candidate = () => (view ??= treeView(snapshot))
  if (incoming.kind === 'commit')
    return {
      kind: 'commit',
      committer,
      proposals,
      get candidate() {
        return candidate()
      },
    }
  const proposal = proposals[0]
  if (proposal == null) throw new Error('Missing proposal')
  return {
    kind: 'proposal',
    proposal,
    get candidate() {
      return candidate()
    },
  }
}

function project(proposal: ProposalFacts): IncomingProposal {
  if (proposal.kind !== 'add' && proposal.kind !== 'update') return structuredClone(proposal)
  const credential = proposal.leaf.credential
  if (!isDefaultCredential(credential) || credential.credentialType !== 1)
    throw new Error('Expected basic proposal credential')
  const identity = new Uint8Array(credential.identity)
  return proposal.kind === 'add'
    ? { kind: 'add', identity, sender: { ...proposal.sender } }
    : { kind: 'update', leafIndex: proposal.leafIndex, identity, sender: { ...proposal.sender } }
}

export function toIncomingChange(facts: IncomingFacts): IncomingChange {
  if (facts.kind === 'commit')
    return {
      kind: 'commit',
      committer: facts.committer == null ? null : { ...facts.committer },
      proposals: facts.proposals.map(project),
    }
  // Standalone Add and Update are refused before caller policy dispatch.
  const proposal = project(facts.proposal)
  if (proposal.kind === 'add' || proposal.kind === 'update')
    throw new Error('Standalone leaf proposal')
  return { kind: 'proposal', proposal }
}
