import { defaultProposalTypes, isDefaultProposal, type UnappliedProposals } from 'ts-mls'

import { StandaloneProposalRefusedError } from '../errors.js'
import { nativeState } from './native-state.js'
import type { EngineState } from './state.js'

export function assertNoPendingLeafProposals(proposals: UnappliedProposals): void {
  for (const { proposal } of Object.values(proposals)) {
    if (
      isDefaultProposal(proposal) &&
      (proposal.proposalType === defaultProposalTypes.add ||
        proposal.proposalType === defaultProposalTypes.update)
    ) {
      throw new StandaloneProposalRefusedError()
    }
  }
}

export function assertStateHasNoPendingLeafProposals(state?: EngineState): void {
  assertNoPendingLeafProposals(state == null ? {} : nativeState(state).unappliedProposals)
}
