import { normalizeDID } from '@kokuin/token'
import {
  decodeSignedHubStatement,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  verifyHubStatement,
} from '@kumiai/hub-chain'
import {
  type GroupExtension,
  type GroupHandle,
  HUB_CONTROLLER_EXTENSION_TYPE,
  readHubAnchorKeys,
} from '@kumiai/mls'
import type { CommitTransition, HubEpochKey } from '@kumiai/rpc'
import { equalBytes } from '@sozai/bytes'

import { readHubEpochKey, rotationHandover } from './hub-signing.js'

export class HubTransitionError extends Error {
  name = 'HubTransitionError'
}

export type CommitTransitionParent = {
  chainID: Uint8Array
  key: HubEpochKey
  extensions: Array<GroupExtension>
}

export async function readCommitTransitionParent(
  parent: GroupHandle,
): Promise<CommitTransitionParent> {
  const anchor = readHubAnchorKeys(parent.anchor)
  if (anchor == null) throw new HubTransitionError('Missing hub anchor')
  return {
    chainID: deriveChainID(anchor.genesisKey),
    key: await readHubEpochKey(parent),
    extensions: parent.extensions().filter(({ type }) => type === HUB_CONTROLLER_EXTENSION_TYPE),
  }
}

export type VerifyCommitTransitionParams = {
  parent: CommitTransitionParent
  candidate: GroupHandle
  transition: CommitTransition
  candidateExtensions: Array<GroupExtension>
  committerDID: string | null
  senderDID: string | undefined
}

export async function verifyCommitTransition({
  parent,
  candidate,
  transition,
  candidateExtensions,
  committerDID,
  senderDID,
}: VerifyCommitTransitionParams): Promise<void> {
  try {
    const signed = decodeSignedHubStatement(transition.rotation)
    const candidateAnchor = readHubAnchorKeys(candidate.anchor)
    if (candidateAnchor == null) throw new Error('Missing hub anchor')
    const chainID = parent.chainID
    if (!equalBytes(chainID, deriveChainID(candidateAnchor.genesisKey))) {
      throw new Error('Candidate hub anchor mismatch')
    }
    const parentKey = parent.key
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
    const childKey = candidate
      .listMembers()
      .some(({ leafIndex }) => leafIndex === candidate.ownLeafIndex)
      ? await readHubEpochKey(candidate)
      : null
    if (
      senderDID == null ||
      committerDID == null ||
      normalizeDID(rotation.committerDID) !== normalizeDID(senderDID) ||
      normalizeDID(rotation.committerDID) !== normalizeDID(committerDID) ||
      normalizeDID(rotation.commitTopic) !== normalizeDID(transition.topicID) ||
      !equalBytes(rotation.parent, parentNode) ||
      (childKey != null && rotation.epoch !== childKey.epoch) ||
      rotation.epoch !== parentKey.epoch + 1 ||
      (childKey != null && !equalBytes(rotation.childKey, childKey.publicKey)) ||
      !equalBytes(rotation.chainID, chainID) ||
      (delegation != null &&
        normalizeDID(delegation.requesterDID) !== normalizeDID(rotation.committerDID))
    ) {
      throw new Error('Rotation bindings mismatch')
    }
    const appended = rotationHandover(
      { extensions: () => parent.extensions },
      { extensions: () => candidateExtensions },
    )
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
