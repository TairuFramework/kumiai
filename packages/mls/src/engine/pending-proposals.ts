import { defaultProposalTypes, isDefaultProposal, type UnappliedProposals } from 'ts-mls'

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
