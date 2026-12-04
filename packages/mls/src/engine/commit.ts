import {
  createCommit,
  type DefaultProposal,
  defaultProposalTypes,
  encode,
  type GroupContextExtension,
  isDefaultProposal,
  mlsMessageEncoder,
  type UnappliedProposals,
} from 'ts-mls'

import type { ClientState } from '../codec.js'

export type EngineProposal = DefaultProposal
export type EnginePendingProposals = UnappliedProposals
export type EngineGroupExtension = GroupContextExtension

export function createEngineCommit(params: Parameters<typeof createCommit>[0]) {
  return createCommit(params)
}

export function encodeEngineMessage(message: Parameters<typeof mlsMessageEncoder>[0]) {
  return encode(mlsMessageEncoder, message)
}

export function removeProposal(removed: number): EngineProposal {
  return { proposalType: defaultProposalTypes.remove, remove: { removed } }
}

export function isAddProposal(
  proposal: EngineProposal,
): proposal is Extract<EngineProposal, { proposalType: 1 }> {
  return proposal.proposalType === defaultProposalTypes.add
}

export function addProposal(
  keyPackage: Extract<EngineProposal, { proposalType: 1 }>['add']['keyPackage'],
): EngineProposal {
  return { proposalType: defaultProposalTypes.add, add: { keyPackage } }
}

export function extensionProposal(extensions: Array<GroupContextExtension>): EngineProposal {
  return {
    proposalType: defaultProposalTypes.group_context_extensions,
    groupContextExtensions: { extensions },
  }
}

export function pendingSelfRemovals(state: ClientState): UnappliedProposals {
  return Object.fromEntries(
    Object.entries(state.unappliedProposals).filter(
      ([, { proposal, senderLeafIndex }]) =>
        isDefaultProposal(proposal) &&
        proposal.proposalType === defaultProposalTypes.remove &&
        proposal.remove.removed === senderLeafIndex &&
        senderLeafIndex !== state.privatePath.leafIndex,
    ),
  )
}

export function restoreRenewalHistory(
  state: ClientState,
  previous: ClientState,
  renewed?: ClientState,
): void {
  const historical = state.historicalReceiverData.get(previous.groupContext.epoch)
  if (historical != null && renewed != null) historical.ratchetTree = previous.ratchetTree
}
