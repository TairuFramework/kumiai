import { createIdentity } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveChainID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { type GroupHandle, readHubAnchorKeys } from '@kumiai/mls'
import type { CommitTransition, PendingCommit } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'

import { signHubDelegationForHandle } from '../../src/hub-signing.js'

type CreateConformanceTransitionParams = {
  parent: GroupHandle
  pending: PendingCommit
  committerDID: string
  topicID?: string
  delegatedRequesterDID?: string
}

export async function createConformanceTransition({
  parent,
  pending,
  committerDID,
  topicID = toB64U(new Uint8Array(32).fill(23)),
  delegatedRequesterDID,
}: CreateConformanceTransitionParams): Promise<CommitTransition> {
  const anchor = readHubAnchorKeys(parent.anchor)
  if (anchor == null) throw new Error('Missing hub anchor')
  const chainID = deriveChainID(anchor.genesisKey)
  if (pending.signRotation == null) throw new Error('Missing rotation signer')
  const rotation = await pending.signRotation({
    chainID,
    committerDID,
    commitTopic: topicID,
    expectedHead: null,
    publishID: 'conformance-rotation',
  })
  if (delegatedRequesterDID == null) {
    return {
      rotation: encodeSignedHubStatement(rotation.signed),
      handover: rotation.handover == null ? null : encodeSignedHubStatement(rotation.handover),
      delegation: null,
      topicID,
    }
  }
  const delegate = hubKeyPairFromSeed(new Uint8Array(32).fill(24))
  const delegation = await signHubDelegationForHandle({
    handle: parent,
    chainID,
    delegateKey: delegate.publicKey,
    requesterDID: delegatedRequesterDID,
    notAfter: Math.floor(Date.now() / 1000) + 60,
    nonce: new Uint8Array(32).fill(25),
  })
  return {
    rotation: encodeSignedHubStatement(
      signHubStatement({
        secretKey: delegate.secretKey,
        statement: decodeHubStatement(rotation.signed.statement),
      }),
    ),
    handover: rotation.handover == null ? null : encodeSignedHubStatement(rotation.handover),
    delegation: encodeSignedHubStatement(delegation.signed),
    topicID,
  }
}

export async function createConformanceCommitter() {
  return await createIdentity({
    keys: [
      { purpose: 'sig', alg: 'EdDSA' },
      { purpose: 'kem', alg: 'X25519' },
    ],
    didMethod: 'peer:4',
  })
}
