import {
  deriveChainID,
  deriveNodeID,
  digestSignedHubStatement,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  commitHubHandover,
  deriveHubEpochKey,
  encodeControlEnvelope,
  HUB_CONTROLLER_EXTENSION_TYPE,
  HUB_EPOCH_KEY_LABEL,
  readHubAnchorKeys,
} from '@kumiai/mls'
import type { RealGroup } from '@kumiai/mls-rpc-testing'
import type { ConformanceMLSGroup } from '@kumiai/rpc-conformance'
import { concatBytes } from '@sozai/bytes'
import {
  createCommit,
  defaultProposalTypes,
  encode,
  makeCustomExtension,
  mlsExporter,
  mlsMessageEncoder,
} from 'ts-mls'

import { withRotationSigner } from '../../src/hub-signing.js'
import { createConformanceTransition } from './commit-transition.js'

export function createHubHandoverBuilder(
  group: RealGroup,
): ConformanceMLSGroup['buildHubHandover'] {
  return async (handover) => {
    const member = group.members[0]
    const peer = member?.peer
    if (peer == null || member == null) throw new Error('Missing independent member')
    const parent = group.committer.handle
    const result = await commitHubHandover({
      identity: group.committer.identity,
      group: parent,
      handover,
    })
    group.committer.handle = result.newGroup
    await peer.process(result.commitMessage)
    const pending = withRotationSigner({
      parent,
      child: result.newGroup,
      pending: {
        commit: result.commitMessage,
        tokens: [],
        bodies: [],
        kind: 'remove',
        journal: result.commitMessage,
        onAccepted: async () => {},
      },
    })
    return {
      commit: result.commitMessage,
      context: { senderDID: group.committer.identity.id },
      transition: await createConformanceTransition({
        parent,
        pending,
        committerDID: group.committer.identity.id,
      }),
    }
  }
}

export function createOverCapHandoverBuilder(
  group: RealGroup,
): ConformanceMLSGroup['buildOverCapHandover'] {
  return async (handover) => {
    const member = group.members[0]
    const peer = member?.peer
    if (peer == null || member == null) throw new Error('Missing independent member')
    const extensions = group.committer.handle.extensions().map(({ type, data }) => {
      return makeCustomExtension({
        extensionType: type,
        extensionData:
          type === HUB_CONTROLLER_EXTENSION_TYPE
            ? concatBytes([Uint8Array.of(65), data.slice(1), encodeSignedHubStatement(handover)])
            : data,
      })
    })
    const result = await createCommit({
      context: peer.context,
      state: peer.state,
      authenticatedData: encodeControlEnvelope({ v: 1 }),
      extraProposals: [
        {
          proposalType: defaultProposalTypes.group_context_extensions,
          groupContextExtensions: { extensions },
        },
      ],
    })
    const anchor = readHubAnchorKeys(member.handle.anchor)
    if (anchor == null) throw new Error('Missing hub anchor')
    const chainID = deriveChainID(anchor.genesisKey)
    const parent = await deriveHubEpochKey({ handle: member.handle })
    const childSeed = await mlsExporter(
      result.newState.keySchedule.exporterSecret,
      HUB_EPOCH_KEY_LABEL,
      new Uint8Array(),
      32,
      peer.context.cipherSuite,
    )
    try {
      const child = hubKeyPairFromSeed(childSeed)
      try {
        return {
          transition: {
            topicID: 'A'.repeat(43),
            rotation: encodeSignedHubStatement(
              signHubStatement({
                secretKey: parent.secretKey,
                statement: {
                  kind: 'rotation',
                  chainID,
                  parent: deriveNodeID({ chainID, publicKey: parent.publicKey }),
                  epoch: parent.epoch + 1,
                  childKey: child.publicKey,
                  committerDID: member.identity.id,
                  commitTopic: 'A'.repeat(43),
                  expectedHead: null,
                  publishID: 'over-cap-handover',
                  handover: digestSignedHubStatement(handover),
                },
              }),
            ),
            handover: encodeSignedHubStatement(handover),
            delegation: null,
          },
          commit: encode(mlsMessageEncoder, result.commit),
          context: { senderDID: member.identity.id },
        }
      } finally {
        child.secretKey.fill(0)
      }
    } finally {
      parent.secretKey.fill(0)
      childSeed.fill(0)
    }
  }
}
