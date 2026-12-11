import { createIdentity, normalizeDID } from '@kokuin/token'
import {
  decodeHubStatement,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  type SignedHubStatement,
  signHubStatement,
} from '@kumiai/hub-chain'
import { deriveHubEpochKey, type GroupHandle, readHubAnchorKeys } from '@kumiai/mls'
import type { CommitTransition, PendingCommit } from '@kumiai/rpc'
import { toB64U } from '@sozai/codec'
import { expect } from 'vitest'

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
  expect(delegatedRequesterDID).not.toBe(committerDID)
  expect(normalizeDID(delegatedRequesterDID)).toBe(committerDID)
  expect(new TextEncoder().encode(delegatedRequesterDID).length).toBeLessThanOrEqual(1024)
  const key = await deriveHubEpochKey({ handle: parent })
  let delegation: SignedHubStatement
  try {
    delegation = signHubStatement({
      secretKey: key.secretKey,
      statement: {
        kind: 'delegation',
        chainID,
        parent: deriveNodeID({ chainID, publicKey: key.publicKey }),
        delegateKey: delegate.publicKey,
        requesterDID: delegatedRequesterDID,
        notAfter: Math.floor(Date.now() / 1000) + 60,
        nonce: new Uint8Array(32).fill(25),
      },
    })
  } finally {
    key.secretKey.fill(0)
  }
  expect(decodeHubStatement(delegation.statement)).toMatchObject({
    kind: 'delegation',
    requesterDID: delegatedRequesterDID,
  })
  return {
    rotation: encodeSignedHubStatement(
      signHubStatement({
        secretKey: delegate.secretKey,
        statement: decodeHubStatement(rotation.signed.statement),
      }),
    ),
    handover: rotation.handover == null ? null : encodeSignedHubStatement(rotation.handover),
    delegation: encodeSignedHubStatement(delegation),
    topicID,
  }
}

export async function createConformanceCommitter(signingOnly: boolean) {
  return await createIdentity({
    keys: signingOnly
      ? [{ purpose: 'sig', alg: 'EdDSA' }]
      : [
          { purpose: 'sig', alg: 'EdDSA' },
          { purpose: 'kem', alg: 'X-Wing' },
        ],
    didMethod: 'peer:4',
  })
}
