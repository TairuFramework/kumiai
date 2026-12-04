import { isDefaultProposal, type UnappliedProposals } from 'ts-mls'

import type { GroupExtension, PendingProposal, ProposalSender } from '../types.js'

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
        const extensions: Array<GroupExtension> = []
        for (const { extensionType, extensionData } of proposal.groupContextExtensions.extensions) {
          // ts-mls exports no structured-data encoder; fail closed as in evaluateGroupContextExtensions.
          if (!(extensionData instanceof Uint8Array)) return other
          extensions.push({ type: extensionType, data: new Uint8Array(extensionData) })
        }
        return { kind: 'groupContextExtensions', extensions, sender }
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
