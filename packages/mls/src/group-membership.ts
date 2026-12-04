import { type DefaultProposal, defaultProposalTypes, encode, mlsMessageEncoder } from 'ts-mls'

import { commitWithEntries } from './group-commit.js'
import { deriveGroup, type GroupHandle, mutexFor } from './group-handle.js'
import type { YieldOptions } from './types.js'

export type RemoveMemberResult = {
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

export type RemoveMemberParams = YieldOptions & {
  group: GroupHandle
  leafIndex: number
  ledgerEntries?: Array<string>
}

export async function removeMember({
  group,
  leafIndex,
  ledgerEntries,
  ...options
}: RemoveMemberParams): Promise<RemoveMemberResult> {
  return mutexFor(group).run(async () => {
    const removeProposal: DefaultProposal = {
      proposalType: defaultProposalTypes.remove,
      remove: { removed: leafIndex },
    }

    const enacted = ledgerEntries ?? []
    const result = await commitWithEntries({
      yield: options.yield,
      group,
      extraProposals: [removeProposal],
      enacted,
    })

    const newGroup = await deriveGroup(group, result.newState, options)
    await newGroup.applyLedgerEntries(result.enacted, options)

    return {
      commitMessage: encode(mlsMessageEncoder, result.commit),
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}
