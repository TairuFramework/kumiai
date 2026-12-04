import {
  type IncomingMessageCallback,
  isDefaultCredential,
  isDefaultProposal,
  type LeafNode,
  leafNodeSources,
  nodeTypes,
  type ProposalWithSender,
} from 'ts-mls'

import type { ClientState } from '../codec.js'
import type { IncomingChange, IncomingProposal, PendingProposal, ProposalSender } from '../types.js'
import { toPendingProposals } from './proposals.js'
import { type TreeView, treeView } from './tree.js'

// Only boundary adapters accept engine leaves; policy gates consume the copied facts.
export type EngineLeaf = LeafNode
export type LeafCredentialFacts = {
  identity: Uint8Array | null
  signaturePublicKey: Uint8Array
}

export type LeafFacts = LeafCredentialFacts & {
  encryptionKey: Uint8Array
  lifetime: { notBefore: bigint; notAfter: bigint } | null
}

export function leafFacts(leaf: EngineLeaf | LeafFacts): LeafFacts {
  if ('identity' in leaf) return leaf
  return {
    identity:
      isDefaultCredential(leaf.credential) && leaf.credential.credentialType === 1
        ? new Uint8Array(leaf.credential.identity)
        : null,
    signaturePublicKey: new Uint8Array(leaf.signaturePublicKey),
    encryptionKey: new Uint8Array(leaf.hpkePublicKey),
    lifetime: leaf.leafNodeSource === leafNodeSources.key_package ? { ...leaf.lifetime } : null,
  }
}

export type ProposalFacts =
  | { kind: 'add'; leaf: LeafFacts; sender: ProposalSender }
  | {
      kind: 'update'
      leafIndex: number
      leaf: LeafFacts
      predecessor: LeafFacts | null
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
  const entries = incoming.kind === 'commit' ? incoming.proposals : [incoming.proposal]
  const proposals = entries.map((entry): ProposalFacts => {
    const { proposal, senderLeafIndex } = entry
    const sender: ProposalSender =
      senderLeafIndex == null
        ? { kind: 'nonMember' }
        : { kind: 'member', leafIndex: senderLeafIndex }
    if (isDefaultProposal(proposal)) {
      if (proposal.proposalType === 1) {
        const leaf = proposal.add.keyPackage.leafNode
        return { kind: 'add', leaf: leafFacts(leaf), sender }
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
        return {
          kind: 'update',
          leafIndex,
          leaf: leafFacts(leaf),
          predecessor: node?.nodeType === nodeTypes.leaf ? leafFacts(node.leaf) : null,
          sender,
        }
      }
    }
    const pending = toPendingProposals({ entry })[0]
    if (pending == null) throw new Error('Missing proposal')
    return pending
  })
  const tree = proposedTree(
    state,
    entries,
    committer?.kind === 'member' ? committer.leafIndex : undefined,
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
  if (proposal.leaf.identity == null) throw new Error('Expected basic proposal credential')
  const identity = new Uint8Array(proposal.leaf.identity)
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

export function proposedTree(
  state: ClientState,
  entries: Array<ProposalWithSender>,
  committerIndex?: number,
): ClientState['ratchetTree'] {
  const tree = state.ratchetTree.slice()
  // RFC 9420 section 12.4: Update, Remove, then Add into the leftmost blank.
  for (const type of [2, 3, 1]) {
    for (const [index, { proposal }] of entries.entries()) {
      if (!isDefaultProposal(proposal) || proposal.proposalType !== type) continue
      const sender = entries[index]?.senderLeafIndex ?? committerIndex
      if (proposal.proposalType === 2 && sender != null)
        tree[sender * 2] = { nodeType: nodeTypes.leaf, leaf: proposal.update.leafNode }
      if (proposal.proposalType === 3) tree[proposal.remove.removed * 2] = undefined
      if (proposal.proposalType === 1) {
        let position = 0
        while (position < tree.length && tree[position] != null) position += 2
        tree[position] = { nodeType: nodeTypes.leaf, leaf: proposal.add.keyPackage.leafNode }
      }
    }
  }
  return tree
}
