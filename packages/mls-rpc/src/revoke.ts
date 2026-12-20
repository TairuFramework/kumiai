import {
  type AuthorityIdentity,
  type EffectClaim,
  type GroupHandle,
  type RevokeBuildResult,
  type RevokeProofInput,
  revokeWithProof,
} from '@kumiai/mls'
import type { CommitDriverPeer, GroupMLS } from '@kumiai/rpc'

import { guardedReplace } from './access.js'
import { withRotationSigner } from './hub-signing.js'
import { groupHandleAccess } from './mls.js'

export type RevokeJournalOptions = {
  serializeJournal: (derived: GroupHandle) => Promise<Uint8Array> | Uint8Array
}

export type PublishRevokeResult =
  | { status: 'committed'; epoch: number; effects: Array<EffectClaim> }
  | Exclude<RevokeBuildResult, { status: 'built' }>

export type PublishRevokeProofParams = {
  identity: AuthorityIdentity
  peer: CommitDriverPeer
  mls: GroupMLS
  input: RevokeProofInput
  options: RevokeJournalOptions
}

export async function publishRevokeProof(
  params: PublishRevokeProofParams,
): Promise<PublishRevokeResult> {
  const { peer, mls, input, options } = params
  const access = groupHandleAccess.get(mls)
  if (access == null) throw new Error('publishRevokeProof requires an adapter-created GroupMLS')
  const finished = Symbol('proof needs no commit')
  let outcome: PublishRevokeResult | undefined
  try {
    await peer.commit({
      build: async () => {
        const built = await access.read(async (group) => {
          const result = await revokeWithProof({ group, ...input, identity: params.identity })
          return { parent: group, result, priorTokens: new Set(group.ledgerTokens) }
        })
        if (built.result.status !== 'built') {
          outcome = built.result
          throw finished
        }
        const effects = built.result.effects
        const { newGroup, commitMessage, epoch } = built.result.result
        const journal = await options.serializeJournal(newGroup)
        return withRotationSigner({
          parent: built.parent,
          child: newGroup,
          pending: {
            commit: commitMessage,
            tokens: built.result.result.carriedTokens,
            bodies: newGroup.ledgerTokens.filter((token) => !built.priorTokens.has(token)),
            kind: 'ledger',
            journal,
            onAccepted: async () => {
              await guardedReplace({ access, next: newGroup })
              outcome = { status: 'committed', epoch: Number(epoch), effects }
            },
          },
        })
      },
      holdLogSends: true,
    })
  } catch (error) {
    if (error !== finished) throw error
  }
  if (outcome == null) throw new Error('Proof commit completed without an outcome')
  return outcome
}
