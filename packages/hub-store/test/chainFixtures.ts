import {
  decodeSignedHubStatement,
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeRecord, ChainRecord, HubStore, PublishParams } from '@kumiai/hub-protocol'
import { fromB64U, toB64U } from '@sozai/codec'

export function chainFixture(seed = 1): {
  chain: ChainRecord & { controllerKey: Uint8Array }
  root: ChainNodeRecord
  topicIDs: [string, string, string, string]
} {
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 1)).publicKey
  const rendezvousKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 2)).publicKey
  const controllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 3)).publicKey
  const chainID = deriveChainID(genesisKey.publicKey)
  const commitTag = toB64U(new Uint8Array(32).fill(4))
  const rendezvousTag = toB64U(new Uint8Array(32).fill(5))
  const topicIDs: [string, string, string, string] = [
    deriveBoundTopicID({ chainID, tag: commitTag }),
    deriveBoundTopicID({ chainID, tag: rendezvousTag }),
    deriveBoundTopicID({
      chainID,
      tag: toB64U(new Uint8Array(32).fill(6)),
    }),
    deriveBoundTopicID({
      chainID,
      tag: toB64U(new Uint8Array(32).fill(7)),
    }),
  ]
  const rootID = toB64U(deriveNodeID({ chainID, publicKey: key }))
  const chain: ChainRecord & { controllerKey: Uint8Array } = {
    chainID: toB64U(chainID),
    genesis: encodeSignedHubStatement(
      signHubStatement({
        statement: {
          kind: 'genesis',
          chainID,
          rootEpoch: 0,
          rootKey: key,
          rendezvousKey,
          initialControllerKey: controllerKey,
          commitTag,
          rendezvousTag,
        },
        secretKey: genesisKey.secretKey,
      }),
    ),
    genesisKey: genesisKey.publicKey,
    rendezvousKey,
    initialControllerKey: controllerKey,
    controllerKey,
    controllerSeq: 0,
    handoverCount: 0,
    version: 1,
    rootID,
    commitTopicID: topicIDs[0],
    rendezvousTopicID: topicIDs[1],
  }
  const root: ChainNodeRecord = {
    chainID: chain.chainID,
    nodeID: rootID,
    key,
    epoch: 0,
    parentID: null,
    committerDID: null,
    publishID: null,
    acceptedSeq: null,
    rotation: null,
    delegation: null,
    handover: null,
    handoverKey: null,
    state: 'live',
    adoptedChild: null,
  }
  return { chain, root, topicIDs }
}

export const DID = 'did:key:alice'

type RotationFixtureParams = {
  chain: ChainRecord & { controllerKey: Uint8Array }
  parent: ChainNodeRecord
  seed?: number
  keySeed?: Uint8Array
  expectedHead?: string | null
  delegationNonce?: string | null
  handoverKey?: Uint8Array
}

export function rotationFixture({
  chain,
  parent,
  seed = 20,
  keySeed,
  expectedHead = parent.acceptedSeq,
  delegationNonce = null,
  handoverKey,
}: RotationFixtureParams): PublishParams & {
  chain: Extract<NonNullable<PublishParams['chain']>, { kind: 'rotation' }>
} {
  const key = hubKeyPairFromSeed(keySeed ?? new Uint8Array(32).fill(seed))
  const publishID = crypto.randomUUID()
  const handover =
    handoverKey == null
      ? null
      : encodeSignedHubStatement(
          signHubStatement({
            statement: {
              kind: 'controllerHandover',
              chainID: fromB64U(chain.chainID),
              epoch: parent.epoch,
              controllerKey: handoverKey,
              index: 1,
            },
            secretKey: key.secretKey,
          }),
        )
  const rotation = encodeSignedHubStatement(
    signHubStatement({
      statement: {
        kind: 'rotation',
        chainID: fromB64U(chain.chainID),
        parent: fromB64U(parent.nodeID),
        epoch: parent.epoch + 1,
        childKey: key.publicKey,
        committerDID: DID,
        commitTopic: chain.commitTopicID,
        expectedHead,
        publishID,
        handover:
          handover == null ? null : digestSignedHubStatement(decodeSignedHubStatement(handover)),
      },
      secretKey: key.secretKey,
    }),
  )
  return {
    senderDID: DID,
    topicID: chain.commitTopicID,
    payload: rotation,
    publishID,
    expectedHead,
    chain: {
      kind: 'rotation',
      chainID: chain.chainID,
      parentID: parent.nodeID,
      delegationNonce,
      child: {
        chainID: chain.chainID,
        nodeID: toB64U(
          deriveNodeID({ chainID: fromB64U(chain.chainID), publicKey: key.publicKey }),
        ),
        parentID: parent.nodeID,
        epoch: parent.epoch + 1,
        key: key.publicKey,
        committerDID: DID,
        publishID,
        acceptedSeq: null,
        rotation,
        delegation:
          delegationNonce == null
            ? null
            : encodeSignedHubStatement(
                signHubStatement({
                  statement: {
                    kind: 'delegation',
                    chainID: fromB64U(chain.chainID),
                    parent: fromB64U(parent.nodeID),
                    delegateKey: key.publicKey,
                    requesterDID: DID,
                    notAfter: 1800000060,
                    nonce: key.publicKey,
                  },
                  secretKey: key.secretKey,
                }),
              ),
        handover,
        handoverKey: handoverKey ?? null,
        state: 'live',
        adoptedChild: null,
      },
    },
  }
}

export async function* chainRotationsFixture(store: HubStore) {
  const { chain, root, topicIDs } = chainFixture()
  await store.registerChain({ chain, root })
  await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
  await store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) })
  let parent = root
  for (let index = 1; index <= 1000; index++) {
    const keySeed = new Uint8Array(32)
    new DataView(keySeed.buffer).setUint32(0, index)
    const rotation = rotationFixture({ chain, parent, keySeed })
    const result = await store.publish(rotation)
    parent = { ...rotation.chain.child, acceptedSeq: result.sequenceID }
    await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: parent.nodeID })
    yield { chain, topicIDs, rotation, result, nodeCount: index + 1 }
  }
}
