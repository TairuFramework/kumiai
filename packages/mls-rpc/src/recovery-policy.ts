import { HubChainErrors } from '@kumiai/hub-chain'
import {
  computeHead,
  type GroupHandle,
  type LeafBinding,
  type VerifiedRecoveryRequest,
  verifyRecoveryRequest,
} from '@kumiai/mls'
import { equalBytes } from '@sozai/bytes'
import { CodedError } from '@sozai/error'

import type { HandleAccess } from './access.js'
import { GroupStateErrors } from './error-registry.js'
import { type RecoverySnapshot, recoverySnapshotOf } from './recovery-snapshot.js'

export type AuthorizeRequesterParams = { group: RecoverySnapshot; requesterDID: string }
export type RecoverySigner = { did: string; binding: LeafBinding | null }
export type OpenCandidateParams = { group: RecoverySnapshot }
export type CandidateAuthority<TScope> = {
  isSignerAllowed: (signer: RecoverySigner) => Promise<boolean>
  assertCurrent: (tx: TScope, signers: Array<RecoverySigner>) => Promise<void>
}
export type RecoveryPolicy<TScope = unknown> = {
  authorizeRequester?: (request: AuthorizeRequesterParams) => Promise<boolean>
  openCandidate?: (candidate: OpenCandidateParams) => Promise<CandidateAuthority<TScope> | null>
}
export class RecoveryAuthorityLostError extends CodedError {
  constructor(message = 'Recovery authority ended', options?: ErrorOptions) {
    super(HubChainErrors.params('RECOVERY_CANDIDATE_REFUSED', { ...options, message }))
    this.name = 'RecoveryAuthorityLostError'
  }
}

type RequesterState = { epoch: bigint; treeHash: Uint8Array; head: Uint8Array }
function requesterState(group: GroupHandle): RequesterState {
  return {
    epoch: group.epoch,
    treeHash: group.treeHash.slice(),
    head: computeHead({
      groupID: group.groupID,
      entryIDs: group.ledger.map(({ entryID }) => entryID),
    }),
  }
}
function sameState(left: RequesterState, right: RequesterState): boolean {
  return (
    left.epoch === right.epoch &&
    equalBytes(left.treeHash, right.treeHash) &&
    equalBytes(left.head, right.head)
  )
}

type AuthorizeRecoveryRequesterParams<TScope> = {
  access: HandleAccess<TScope>
  request: Uint8Array
  authorize: NonNullable<RecoveryPolicy['authorizeRequester']>
  seal: (group: GroupHandle) => Promise<Uint8Array>
}
export async function authorizeRecoveryRequester<TScope>(
  params: AuthorizeRecoveryRequesterParams<TScope>,
): Promise<Uint8Array> {
  const { access, request, authorize, seal } = params
  for (let attempt = 0; attempt < 3; attempt++) {
    const captured = await access.read(async (group) => {
      let verified: VerifiedRecoveryRequest
      try {
        verified = await verifyRecoveryRequest({
          token: new TextDecoder().decode(request),
          crypto: group.crypto,
        })
      } catch (error) {
        await seal(group)
        throw error
      }
      if (
        verified.groupID !== group.groupID ||
        group.findMemberLeafIndex(verified.requesterDID) === undefined
      ) {
        await seal(group)
        throw GroupStateErrors.create('RECOVERY_REQUESTER_DENIED', {
          message: 'Recovery requester is outside the group',
        })
      }
      return {
        kind: 'captured',
        state: requesterState(group),
        group: recoverySnapshotOf(group),
        requesterDID: verified.requesterDID,
      } as const
    })
    const allowed = await authorize({ group: captured.group, requesterDID: captured.requesterDID })
    const reply = await access.read(async (group) => {
      if (!sameState(captured.state, requesterState(group))) return null
      if (!allowed)
        throw GroupStateErrors.create('RECOVERY_REQUESTER_DENIED', {
          message: 'Recovery requester denied by the application',
        })
      return await seal(group)
    })
    if (reply != null) return reply
  }
  throw GroupStateErrors.create('RECOVERY_SNAPSHOT_CHANGED', {
    message: 'Group changed during recovery authorisation',
  })
}
