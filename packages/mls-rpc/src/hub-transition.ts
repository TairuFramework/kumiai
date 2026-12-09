import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import { type GroupHandle, readHubAnchorKeys } from '@kumiai/mls'
import type { CommitTransition } from '@kumiai/rpc'
import { equalBytes } from '@sozai/bytes'

import { readHubEpochKey, rotationHandover } from './hub-signing.js'

export class HubTransitionError extends Error {
  name = 'HubTransitionError'
}

export type VerifyCommitTransitionParams = {
  parent: GroupHandle
  candidate: GroupHandle
  transition: CommitTransition
}

export async function verifyCommitTransition({
  parent,
  candidate,
  transition,
}: VerifyCommitTransitionParams): Promise<void> {
  try {
    const signed = decodeSignedHubStatement(transition.rotation)
    const anchor = readHubAnchorKeys(parent.anchor)
    const candidateAnchor = readHubAnchorKeys(candidate.anchor)
    if (anchor == null || candidateAnchor == null) throw new Error('Missing hub anchor')
    const chainID = deriveChainID(anchor.genesisKey)
    if (!equalBytes(chainID, deriveChainID(candidateAnchor.genesisKey))) {
      throw new Error('Candidate hub anchor mismatch')
    }
    const parentKey = await readHubEpochKey(parent)
    const parentNode = deriveNodeID({ chainID, publicKey: parentKey.publicKey })
    let signer = parentKey.publicKey
    const delegation =
      transition.delegation == null
        ? null
        : verifyHubStatement({
            signed: decodeSignedHubStatement(transition.delegation),
            publicKey: signer,
            kind: 'delegation',
          })
    if (delegation != null) {
      if (!equalBytes(delegation.parent, parentNode) || !equalBytes(delegation.chainID, chainID)) {
        throw new Error('Delegation parent or chain mismatch')
      }
      signer = delegation.delegateKey
    }
    const rotation = verifyHubStatement({ signed, publicKey: signer, kind: 'rotation' })
    const childKey = await readHubEpochKey(candidate)
    if (
      !equalBytes(rotation.parent, parentNode) ||
      rotation.epoch !== childKey.epoch ||
      rotation.epoch !== parentKey.epoch + 1 ||
      !equalBytes(rotation.childKey, childKey.publicKey) ||
      !equalBytes(rotation.chainID, chainID) ||
      (delegation != null && delegation.requesterDID !== rotation.committerDID)
    ) {
      throw new Error('Rotation bindings mismatch')
    }
    const appended = rotationHandover(parent, candidate)
    if (appended == null) {
      if (transition.handover != null || rotation.handover != null) {
        throw new Error('Unexpected handover')
      }
    } else if (
      transition.handover == null ||
      rotation.handover == null ||
      !equalBytes(
        digestSignedHubStatement(decodeSignedHubStatement(transition.handover)),
        appended.digest,
      ) ||
      !equalBytes(rotation.handover, appended.digest)
    ) {
      throw new Error('Handover digest mismatch')
    }
  } catch (cause) {
    throw new HubTransitionError('Invalid hub commit transition', { cause })
  }
}
