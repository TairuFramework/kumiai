import {
  createCommit,
  type DefaultProposal,
  defaultProposalTypes,
  encode,
  isDefaultProposal,
  mlsMessageEncoder,
} from 'ts-mls'

import type { GroupExtension } from '../types.js'
import { toEngineExtensions } from './extensions.js'
import { type IncomingFacts, incomingFacts, proposedTree } from './incoming.js'
import { decodePublicPackage, type KeyPackageBytes } from './key-package-codec.js'
import type { EngineContext, EngineState } from './state.js'
import { type TreeView, treeView } from './tree.js'

export type EngineProposal =
  | { kind: 'add'; keyPackage: KeyPackageBytes }
  | { kind: 'remove'; removed: number }

function proposalsForCommit(
  proposals: Array<EngineProposal>,
  extensions?: Array<GroupExtension>,
): Array<DefaultProposal> {
  const result = proposals.map(
    (proposal): DefaultProposal =>
      proposal.kind === 'add'
        ? {
            proposalType: defaultProposalTypes.add,
            add: { keyPackage: decodePublicPackage(proposal.keyPackage) },
          }
        : { proposalType: defaultProposalTypes.remove, remove: { removed: proposal.removed } },
  )
  if (extensions != null)
    result.push({
      proposalType: defaultProposalTypes.group_context_extensions,
      groupContextExtensions: { extensions: toEngineExtensions(extensions) },
    })
  return result
}

export async function createEngineCommit(params: {
  state: EngineState
  context: EngineContext
  proposals: Array<EngineProposal>
  extensions?: Array<GroupExtension>
  ratchetTreeExtension: boolean
  authenticatedData: Uint8Array
}): Promise<{ state: EngineState; commit: Uint8Array; welcome?: Uint8Array }> {
  const result = await createCommit({
    state: params.state,
    context: params.context,
    extraProposals: proposalsForCommit(params.proposals, params.extensions),
    ratchetTreeExtension: params.ratchetTreeExtension,
    authenticatedData: params.authenticatedData,
  })
  return {
    state: result.newState as EngineState,
    commit: encode(mlsMessageEncoder, result.commit),
    ...(result.welcome == null ? {} : { welcome: encode(mlsMessageEncoder, result.welcome) }),
  }
}

export function removeProposal(removed: number): EngineProposal {
  return { kind: 'remove', removed }
}

export function isAddProposal(
  proposal: EngineProposal,
): proposal is Extract<EngineProposal, { kind: 'add' }> {
  return proposal.kind === 'add'
}

export function addProposal(keyPackage: KeyPackageBytes): EngineProposal {
  return { kind: 'add', keyPackage }
}

export function commitPreview(state: EngineState, proposals: Array<EngineProposal>): TreeView {
  const entries = [
    ...Object.values(state.unappliedProposals),
    ...proposalsForCommit(proposals).map((proposal) => ({
      proposal,
      senderLeafIndex: state.privatePath.leafIndex,
    })),
  ]
  return treeView({ ...state, ratchetTree: proposedTree(state, entries) })
}

export function commitFacts(
  state: EngineState,
  proposals: Array<EngineProposal>,
  extensions?: Array<GroupExtension>,
): IncomingFacts {
  return incomingFacts(state, {
    kind: 'commit',
    senderLeafIndex: state.privatePath.leafIndex,
    proposals: [
      ...Object.values(state.unappliedProposals),
      ...proposalsForCommit(proposals, extensions).map((proposal) => ({
        proposal,
        senderLeafIndex: state.privatePath.leafIndex,
      })),
    ],
  })
}

export function pendingSelfRemovals(state: EngineState): EngineState {
  return {
    ...state,
    unappliedProposals: Object.fromEntries(
      Object.entries(state.unappliedProposals).filter(
        ([, { proposal, senderLeafIndex }]) =>
          isDefaultProposal(proposal) &&
          proposal.proposalType === defaultProposalTypes.remove &&
          proposal.remove.removed === senderLeafIndex &&
          senderLeafIndex !== state.privatePath.leafIndex,
      ),
    ),
  }
}

export function restoreRenewalHistory(
  state: EngineState,
  previous: EngineState,
  renewed?: EngineState,
): void {
  const historical = state.historicalReceiverData.get(previous.groupContext.epoch)
  if (historical != null && renewed != null) historical.ratchetTree = previous.ratchetTree
}
