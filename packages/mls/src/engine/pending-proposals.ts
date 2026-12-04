import { defaultProposalTypes, isDefaultProposal, type UnappliedProposals } from 'ts-mls'

import type { ClientState } from '../codec.js'
import { StandaloneProposalRefusedError } from '../errors.js'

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

export function assertStateHasNoPendingLeafProposals(state?: ClientState): void {
  assertNoPendingLeafProposals(state?.unappliedProposals ?? {})
}
