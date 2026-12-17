import type { SignedHubStatement } from '@kumiai/hub-chain'

import { createControllerHeadCache } from './embedded-resolver.js'
import { removeProposal } from './engine/commit.js'
import { commitWithEntries } from './group-commit.js'
import { deriveGroup, type GroupHandle, mutexFor } from './group-handle.js'
import { type AuthorityIdentity, assertGroupAuthority } from './identity.js'
import type { YieldOptions } from './types.js'

export type RemoveMemberResult = {
  carriedTokens: Array<string>
  commitMessage: Uint8Array
  newGroup: GroupHandle
  epoch: bigint
}

export type RemoveMemberParams = YieldOptions & {
  group: GroupHandle
  identity: AuthorityIdentity
  leafIndex: number
  ledgerEntries?: Array<string>
  hubHandover?: SignedHubStatement
}

export async function removeMember({
  group,
  identity,
  leafIndex,
  ledgerEntries,
  hubHandover,
  ...options
}: RemoveMemberParams): Promise<RemoveMemberResult> {
  assertGroupAuthority({ identity, memberDID: group.credential.id })
  const operationOptions = { ...options, controllerHeadCache: createControllerHeadCache() }
  return mutexFor(group).run(async () => {
    const proposal = removeProposal(leafIndex)

    const enacted = ledgerEntries ?? []
    const result = await commitWithEntries({
      identity,
      controllerHeadCache: operationOptions.controllerHeadCache,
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
      options: operationOptions,
      capabilityTokens: result.capabilityTokens,
    })
    await newGroup.applyLedgerEntries(result.enacted, operationOptions)

    return {
      carriedTokens: result.carriedTokens,
      commitMessage: result.commit,
      newGroup,
      epoch: newGroup.epoch,
    }
  })
}
