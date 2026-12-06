import {
  type CommitInviteParams,
  type CommitInviteResult,
  type CommitLedgerEntriesResult,
  commitInvite,
  commitLedgerEntries,
  type GroupHandle,
  type Invite,
  type RemoveMemberResult,
  removeMember,
} from '@kumiai/mls'
import type { GroupMLS, PendingCommit } from '@kumiai/rpc'

import { guardedReplace } from './access.js'
import { groupHandleAccess } from './mls.js'

export type CommitBuild = () => Promise<PendingCommit>

export type PendingCommitOptions<TResult> = {
  serializeJournal: (params: { result: TResult }) => Uint8Array | Promise<Uint8Array>
  adopt?: (params: { result: TResult; journal: Uint8Array }) => Promise<void>
}

export type BuildLedgerCommitParams = {
  mls: GroupMLS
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
  mls: GroupMLS
  now: CommitInviteParams['now']
  prepare: (params: { group: GroupHandle }) => Promise<PreparedInviteCommit>
}

export type PreparedRemoveCommit = {
  ledgerEntries: Array<string>
  options: PendingCommitOptions<RemoveMemberResult>
}

export type BuildRemoveCommitParams = {
  mls: GroupMLS
  memberDID: string
  prepare: (params: { group: GroupHandle; leafIndex: number }) => Promise<PreparedRemoveCommit>
}

export function buildLedgerCommit(params: BuildLedgerCommitParams): CommitBuild {
  return async () => {
    const access = groupHandleAccess.get(params.mls)
    if (access == null) throw new Error('buildLedgerCommit requires an adapter-created GroupMLS')
    return await access.read(async (group) => {
      const result = await commitLedgerEntries({ group, tokens: params.tokens })
      const journal = await params.options.serializeJournal({ result })
      return {
        commit: result.commitMessage,
        bodies: params.tokens,
        tokens: result.carriedTokens,
        kind: 'ledger',
        journal,
        onAccepted: async () => {
          if (params.options.adopt != null) await params.options.adopt({ result, journal })
          else await guardedReplace({ access, next: result.newGroup })
        },
      }
    })
  }
}

export function buildInviteCommit(params: BuildInviteCommitParams): CommitBuild {
  return async () => {
    const access = groupHandleAccess.get(params.mls)
    if (access == null) throw new Error('buildInviteCommit requires an adapter-created GroupMLS')
    return await access.read(async (group) => {
      const held = new Set(group.ledgerTokens)
      const { invite, keyPackage, options } = await params.prepare({ group })
      const addedTokens = invite.ledgerEntries.filter((token) => !held.has(token))
      const result: InviteCommitResult = {
        ...(await commitInvite({ now: params.now, group, invite, keyPackage })),
        addedTokens,
      }
      const journal = await options.serializeJournal({ result })
      return {
        commit: result.commitMessage,
        bodies: addedTokens,
        tokens: result.carriedTokens,
        kind: 'invite',
        journal,
        onAccepted: async () => {
          if (options.adopt != null) await options.adopt({ result, journal })
          else await guardedReplace({ access, next: result.newGroup })
        },
      }
    })
  }
}

export function buildRemoveCommit(params: BuildRemoveCommitParams): CommitBuild {
  return async () => {
    const access = groupHandleAccess.get(params.mls)
    if (access == null) throw new Error('buildRemoveCommit requires an adapter-created GroupMLS')
    return await access.read(async (group) => {
      const leafIndex = group.findMemberLeafIndex(params.memberDID)
      if (leafIndex == null) throw new Error(`Member ${params.memberDID} not found in MLS group`)
      const { ledgerEntries, options } = await params.prepare({ group, leafIndex })
      const result = await removeMember({ group, leafIndex, ledgerEntries })
      const journal = await options.serializeJournal({ result })
      return {
        commit: result.commitMessage,
        bodies: ledgerEntries,
        tokens: result.carriedTokens,
        kind: 'remove',
        journal,
        onAccepted: async () => {
          if (options.adopt != null) await options.adopt({ result, journal })
          else await guardedReplace({ access, next: result.newGroup })
        },
      }
    })
  }
}
