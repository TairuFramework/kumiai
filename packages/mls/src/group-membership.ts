import type { SignedHubStatement } from '@kumiai/hub-chain'

import { removeProposal } from './engine/commit.js'
import { commitWithEntries } from './group-commit.js'
import { deriveGroup, type GroupHandle, mutexFor } from './group-handle.js'
import type { YieldOptions } from './types.js'

export type RemoveMemberResult = {
  carriedTokens: Array<string>
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

export type RemoveMemberParams = YieldOptions & {
  group: GroupHandle
  leafIndex: number
  ledgerEntries?: Array<string>
  hubHandover?: SignedHubStatement
}

export async function removeMember({
  group,
  leafIndex,
  ledgerEntries,
  hubHandover,
  ...options
}: RemoveMemberParams): Promise<RemoveMemberResult> {
  return mutexFor(group).run(async () => {
    const proposal = removeProposal(leafIndex)

    const enacted = ledgerEntries ?? []
    const result = await commitWithEntries({
      yield: options.yield,
      group,
      proposals: [proposal],
      enacted,
      hubHandover,
      requireAdmin: true,
    })

    const newGroup = await deriveGroup({
      group,
      state: result.state,
      options,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, options)

    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}
