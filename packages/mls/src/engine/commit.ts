import {
  createCommit,
  type DefaultProposal,
  defaultProposalTypes,
  encode,
  isDefaultProposal,
  makeCustomExtension,
  mlsMessageEncoder,
} from 'ts-mls'

import type { GroupExtension } from '../types.js'
import { toEngineExtensions } from './extensions.js'
import { type IncomingFacts, incomingFacts, proposedTree } from './incoming.js'
import { decodePublicPackage, type KeyPackageBytes } from './key-package-codec.js'
import { recordLeafChanges } from './leaf-changes.js'
import { type NativeState, nativeContext, nativeState } from './native-state.js'
import type { EngineContext, EngineState } from './state.js'
import { type TreeView, treeView } from './tree.js'

export type EngineProposal =
  { kind: 'add'; keyPackage: KeyPackageBytes } | { kind: 'remove'; removed: number }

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

export type CreateEngineCommitParams = {
  state: EngineState
  context: EngineContext
  proposals: Array<EngineProposal>
  extensions?: Array<GroupExtension>
  groupInfoExtensions?: Array<GroupExtension>
  ratchetTreeExtension: boolean
  authenticatedData: Uint8Array
}

export type EngineCommit = { state: EngineState; commit: Uint8Array; welcome?: Uint8Array }

export async function createEngineCommit(params: CreateEngineCommitParams): Promise<EngineCommit> {
  const extraProposals = proposalsForCommit(params.proposals, params.extensions)
  const result = await createCommit({
    state: nativeState(params.state),
    context: nativeContext(params.context),
    extraProposals,
    groupInfoExtensions:
      params.groupInfoExtensions == null
        ? undefined
        : params.groupInfoExtensions.map((extension) =>
            makeCustomExtension({ extensionType: extension.type, extensionData: extension.data }),
          ),
    ratchetTreeExtension: params.ratchetTreeExtension,
    authenticatedData: params.authenticatedData,
  })
  const state = result.newState as NativeState
  recordLeafChanges({
    before: params.state,
    after: state,
    proposals: [
      ...Object.values(nativeState(params.state).unappliedProposals),
      ...extraProposals.map((proposal) => ({ proposal, senderLeafIndex: undefined })),
    ],
    external: false,
  })
  return {
    state,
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
    ...Object.values(nativeState(state).unappliedProposals),
    ...proposalsForCommit(proposals).map((proposal) => ({
      proposal,
      senderLeafIndex: nativeState(state).privatePath.leafIndex,
    })),
  ]
  return treeView({
    ...nativeState(state),
    ratchetTree: proposedTree({ state: nativeState(state), entries }),
  } as NativeState)
}

export type CommitFactsParams = {
  state: EngineState
  proposals: Array<EngineProposal>
  extensions?: Array<GroupExtension>
}

export function commitFacts({ state, proposals, extensions }: CommitFactsParams): IncomingFacts {
  return incomingFacts(nativeState(state), {
    kind: 'commit',
    senderLeafIndex: nativeState(state).privatePath.leafIndex,
    proposals: [
      ...Object.values(nativeState(state).unappliedProposals),
      ...proposalsForCommit(proposals, extensions).map((proposal) => ({
        proposal,
        senderLeafIndex: nativeState(state).privatePath.leafIndex,
      })),
    ],
  })
}

export function pendingSelfRemovals(state: EngineState): EngineState {
  return {
    ...nativeState(state),
    unappliedProposals: Object.fromEntries(
      Object.entries(nativeState(state).unappliedProposals).filter(
        ([, { proposal, senderLeafIndex }]) =>
          isDefaultProposal(proposal) &&
          proposal.proposalType === defaultProposalTypes.remove &&
          proposal.remove.removed === senderLeafIndex &&
          senderLeafIndex !== nativeState(state).privatePath.leafIndex,
      ),
    ),
  } as NativeState
}

export type RestoreRenewalHistoryParams = {
  state: EngineState
  previous: EngineState
  renewed?: EngineState
}

export function restoreRenewalHistory({
  state,
  previous,
  renewed,
}: RestoreRenewalHistoryParams): void {
  const historical = nativeState(state).historicalReceiverData.get(
    nativeState(previous).groupContext.epoch,
  )
  if (historical != null && renewed != null)
    historical.ratchetTree = nativeState(previous).ratchetTree
}
