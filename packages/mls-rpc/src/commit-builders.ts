import type { SignedHubStatement } from '@kumiai/hub-chain'
import {
  type AuthorityIdentity,
  type CommitInviteParams,
  type CommitInviteResult,
  type CommitLedgerEntriesResult,
  commitInvite,
  commitLedgerEntries,
  type DeviceWriteResult,
  type GroupHandle,
  type Invite,
  type RemoveMemberResult,
  type RenewLeafParams,
  removeLapsedLeaves,
  removeMember,
  renewLeaf,
} from '@kumiai/mls'
import type { PendingCommit } from '@kumiai/rpc'

import { guardedReplace, type HandleAccess } from './access.js'
import { withRotationSigner } from './hub-signing.js'

class RemovalSetChangedError extends Error {
  override name = 'HeadMismatchError'
}

export type CommitBuild = () => Promise<PendingCommit>

export type PendingCommitOptions<TResult> = {
  serializeJournal: (params: { result: TResult }) => Uint8Array | Promise<Uint8Array>
  adopt?: (params: { result: TResult; journal: Uint8Array }) => Promise<void>
}

export type BuildLedgerCommitParams = {
  identity: AuthorityIdentity
  access: HandleAccess
  tokens: Array<string>
  options: PendingCommitOptions<CommitLedgerEntriesResult>
}

export type InviteCommitResult = CommitInviteResult & { addedTokens: Array<string> }

export type PreparedInviteCommit = {
  invite: Invite
  keyPackage: CommitInviteParams['keyPackage']
  options: PendingCommitOptions<InviteCommitResult>
}

export type BuildInviteCommitParams = {
  identity: AuthorityIdentity
  access: HandleAccess
  now: CommitInviteParams['now']
  prepare: (params: { group: GroupHandle }) => Promise<PreparedInviteCommit>
}

export type PreparedRemoveCommit = {
  hubHandover?: SignedHubStatement
  ledgerEntries: Array<string>
  options: PendingCommitOptions<RemoveMemberResult>
}

export type BuildRemoveCommitParams = {
  identity: AuthorityIdentity
  access: HandleAccess
  memberDID: string
  prepare: (params: { group: GroupHandle; leafIndex: number }) => Promise<PreparedRemoveCommit>
}

export function buildLedgerCommit(params: BuildLedgerCommitParams): CommitBuild {
  return async () => {
    const access = params.access
    return await access.read(async (group) => {
      const result = await commitLedgerEntries({
        identity: params.identity,
        group,
        tokens: params.tokens,
      })
      const journal = await params.options.serializeJournal({ result })
      return withRotationSigner({
        parent: group,
        child: result.newGroup,
        pending: {
          commit: result.commitMessage,
          bodies: params.tokens,
          tokens: result.carriedTokens,
          kind: 'ledger',
          journal,
          onAccepted: async () => {
            if (params.options.adopt != null) await params.options.adopt({ result, journal })
            else await guardedReplace({ access, next: result.newGroup })
          },
        },
      })
    })
  }
}

export function buildInviteCommit(params: BuildInviteCommitParams): CommitBuild {
  return async () => {
    const access = params.access
    return await access.read(async (group) => {
      const held = new Set(group.ledgerTokens)
      const { invite, keyPackage, options } = await params.prepare({ group })
      const addedTokens = invite.ledgerEntries.filter((token) => !held.has(token))
      const result: InviteCommitResult = {
        ...(await commitInvite({
          identity: params.identity,
          now: params.now,
          group,
          invite,
          keyPackage,
        })),
        addedTokens,
      }
      const journal = await options.serializeJournal({ result })
      return withRotationSigner({
        parent: group,
        child: result.newGroup,
        pending: {
          commit: result.commitMessage,
          bodies: addedTokens,
          tokens: result.carriedTokens,
          kind: 'invite',
          journal,
          onAccepted: async () => {
            if (options.adopt != null) await options.adopt({ result, journal })
            else await guardedReplace({ access, next: result.newGroup })
          },
        },
      })
    })
  }
}

export function buildRemoveCommit(params: BuildRemoveCommitParams): CommitBuild {
  return async () => {
    const access = params.access
    return await access.read(async (group) => {
      const leafIndex = group.findMemberLeafIndex(params.memberDID)
      if (leafIndex == null) throw new Error(`Member ${params.memberDID} not found in MLS group`)
      const { ledgerEntries, options, hubHandover } = await params.prepare({ group, leafIndex })
      const result = await removeMember({
        identity: params.identity,
        group,
        leafIndex,
        ledgerEntries,
        hubHandover,
      })
      const journal = await options.serializeJournal({ result })
      return withRotationSigner({
        parent: group,
        child: result.newGroup,
        pending: {
          commit: result.commitMessage,
          bodies: ledgerEntries,
          tokens: result.carriedTokens,
          kind: 'remove',
          journal,
          onAccepted: async () => {
            if (options.adopt != null) await options.adopt({ result, journal })
            else await guardedReplace({ access, next: result.newGroup })
          },
        },
      })
    })
  }
}

export type LifecycleCommit = (build: CommitBuild) => Promise<void>

export type RenewalCommitResult = DeviceWriteResult & { bodies: Array<string> }

export type PublishLeafRenewalParams = {
  access: HandleAccess
  commit: LifecycleCommit
  input: Omit<RenewLeafParams, 'group'>
  options: PendingCommitOptions<RenewalCommitResult>
}

export type LapseRemovalCommitResult = DeviceWriteResult & {
  removedDIDs: Array<string>
  bodies: Array<string>
}

export type PublishLapseRemovalParams = {
  identity: AuthorityIdentity
  access: HandleAccess
  commit: LifecycleCommit
  prepareHandover?: (params: {
    group: GroupHandle
    removedDIDs: Array<string>
  }) => Promise<SignedHubStatement | null>
  beforeBuild?: () => Promise<void>
  beforeJournal?: (params: {
    group: GroupHandle
    result: LapseRemovalCommitResult
  }) => Promise<void>
  options: PendingCommitOptions<LapseRemovalCommitResult>
}

export async function publishLeafRenewal(params: PublishLeafRenewalParams): Promise<number> {
  const { access, options } = params
  let epoch: number | undefined
  await params.commit(async () => {
    return await access.read(async (group) => {
      const prior = new Set(group.ledgerTokens)
      const built = await renewLeaf({ ...params.input, group })
      const result: RenewalCommitResult = {
        ...built,
        bodies: built.newGroup.ledgerTokens.filter((token) => !prior.has(token)),
      }
      const journal = await options.serializeJournal({ result })
      return withRotationSigner({
        parent: group,
        child: result.newGroup,
        pending: {
          commit: result.commitMessage,
          tokens: result.carriedTokens,
          bodies: result.bodies,
          kind: 'ledger',
          journal,
          onAccepted: async () => {
            if (options.adopt != null) await options.adopt({ result, journal })
            else await guardedReplace({ access, next: result.newGroup })
            epoch = Number(result.epoch)
          },
        },
      })
    })
  })
  if (epoch == null) throw new Error('Leaf renewal was not adopted')
  return epoch
}

export async function publishLapseRemoval(
  params: PublishLapseRemovalParams,
): Promise<Array<string>> {
  class NoLapsedLeaves extends Error {}
  const { access, options } = params
  if (
    (await access.read((group) => removeLapsedLeaves({ group, identity: params.identity })))
      .result == null
  )
    return []
  let removed: Array<string> | undefined
  try {
    await params.commit(async () => {
      await params.beforeBuild?.()
      return access.read(async (group) => {
        const prior = new Set(group.ledgerTokens)
        let built = await removeLapsedLeaves({ group, identity: params.identity })
        if (built.result == null) throw new NoLapsedLeaves()
        const hubHandover = await params.prepareHandover?.({ group, removedDIDs: built.removed })
        if (hubHandover != null) {
          const prepared = new Set(built.removed)
          built = await removeLapsedLeaves({ group, identity: params.identity, hubHandover })
          if (
            prepared.size !== new Set(built.removed).size ||
            built.removed.some((did) => !prepared.has(did))
          ) {
            throw new RemovalSetChangedError(
              'Lapsed removal set changed during handover preparation',
            )
          }
        }
        if (built.result == null) throw new NoLapsedLeaves()
        const result: LapseRemovalCommitResult = {
          ...built.result,
          removedDIDs: built.removed,
          bodies: built.result.newGroup.ledgerTokens.filter((token) => !prior.has(token)),
        }
        await params.beforeJournal?.({ group, result })
        const journal = await options.serializeJournal({ result })
        return withRotationSigner({
          parent: group,
          child: result.newGroup,
          pending: {
            commit: result.commitMessage,
            tokens: result.carriedTokens,
            bodies: result.bodies,
            kind: 'remove',
            journal,
            onAccepted: async () => {
              if (options.adopt != null) await options.adopt({ result, journal })
              else await guardedReplace({ access, next: result.newGroup })
              removed = result.removedDIDs
            },
          },
        })
      })
    })
    if (removed == null) throw new Error('Lapse removal was not adopted')
  } catch (error) {
    if (!(error instanceof NoLapsedLeaves)) throw error
  }
  return removed ?? []
}
