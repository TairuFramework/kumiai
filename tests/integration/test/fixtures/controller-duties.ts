import type { HubKeyPair } from '@kumiai/hub-chain'
import { encodeSignedHubStatement, signHubStatement } from '@kumiai/hub-chain'
import type { HubClient } from '@kumiai/hub-client'
import { commitHubHandover } from '@kumiai/mls'
import { createRotationSigner, signHubProofForHandle } from '@kumiai/mls-rpc'
import type { RealMember } from '@kumiai/mls-rpc-testing'
import type { AdoptionRecord } from '@kumiai/rpc'
import { toB64, toB64U } from '@sozai/codec'

type ControllerDutiesParams = {
  alice: RealMember
  raw: HubClient
  audience: string
  chainID: Uint8Array
  topicID: string
  expectedHead: string
  successor: HubKeyPair
  count: number
}
export async function controllerDuties(
  params: ControllerDutiesParams,
): Promise<Array<AdoptionRecord>> {
  const { alice, raw, audience, chainID, topicID, successor, count } = params
  let expectedHead = params.expectedHead
  const records: Array<AdoptionRecord> = []
  for (let index = 1; index < count; index++) {
    const proof = await signHubProofForHandle({
      handle: alice.handle,
      audience,
      requesterDID: alice.identity.id,
      chainID,
      issuedAt: Math.floor(Date.now() / 1000),
    })
    await raw.proveChain({ proof: toB64(encodeSignedHubStatement(proof.signed)) })
    const epoch = Number(alice.handle.epoch)
    const handover = signHubStatement({
      secretKey: successor.secretKey,
      statement: {
        kind: 'controllerHandover',
        chainID,
        epoch,
        index: index + 1,
        controllerKey: successor.publicKey,
      },
    })
    const child = await commitHubHandover({
      identity: alice.identity,
      group: alice.handle,
      handover,
      yield: false,
    })
    const publishID = `duty-${index}`
    const rotation = await createRotationSigner({
      parent: alice.handle,
      child: child.newGroup,
    }).signRotation({
      chainID,
      committerDID: alice.identity.id,
      commitTopic: topicID,
      expectedHead,
      publishID,
    })
    const accepted = await raw.publish({
      topicID,
      expectedHead,
      publishID,
      payload: child.commitMessage,
      rotation: toB64(encodeSignedHubStatement(rotation.signed)),
      handover: toB64(encodeSignedHubStatement(handover)),
    })
    expectedHead = accepted.sequenceID
    records.push({
      audience,
      publishID,
      parentNodeID: toB64U(rotation.parent),
      childNodeID: toB64U(rotation.child),
      parentEpoch: epoch,
      signerKey: { alg: 'Ed25519', bytes: successor.publicKey },
      signerIndex: index,
      handover: { index: index + 1, successorKey: { alg: 'Ed25519', bytes: successor.publicKey } },
    })
    alice.handle = child.newGroup
  }
  return records
}
