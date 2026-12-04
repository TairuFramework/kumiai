import { isDefaultProposal, type UnappliedProposals } from 'ts-mls'

import type { PendingProposal, ProposalSender } from '../types.js'
import { fromEngineExtensionList } from './extensions.js'

export function toPendingProposals(proposals: UnappliedProposals): Array<PendingProposal> {
  return Object.values(proposals).map(({ proposal, senderLeafIndex }): PendingProposal => {
    const sender: ProposalSender =
      senderLeafIndex === undefined
        ? { kind: 'nonMember' }
        : { kind: 'member', leafIndex: senderLeafIndex }
    const other: PendingProposal = { kind: 'other', proposalType: proposal.proposalType, sender }
    if (!isDefaultProposal(proposal)) return other
    switch (proposal.proposalType) {
      case 3:
        return { kind: 'remove', removed: proposal.remove.removed, sender }
      case 7: {
        return {
          kind: 'groupContextExtensions',
          extensions: fromEngineExtensionList(proposal.groupContextExtensions.extensions),
          sender,
        }
      }
      case 4:
        return { kind: 'psk', sender }
      case 5:
        return { kind: 'reinit', sender }
      case 6:
        return { kind: 'externalInit', sender }
      default:
        return other
    }
  })
}
