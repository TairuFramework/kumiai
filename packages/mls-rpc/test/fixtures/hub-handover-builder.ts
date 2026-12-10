import { encodeSignedHubStatement } from '@kumiai/hub-chain'
import {
  commitHubHandover,
  encodeControlEnvelope,
  HUB_CONTROLLER_EXTENSION_TYPE,
} from '@kumiai/mls'
import type { RealGroup } from '@kumiai/mls-rpc-testing'
import type { ConformanceMLSGroup } from '@kumiai/rpc-conformance'
import { concatBytes } from '@sozai/bytes'
import {
  createCommit,
  defaultProposalTypes,
  encode,
  makeCustomExtension,
  mlsMessageEncoder,
} from 'ts-mls'

export function createHubHandoverBuilder(
  group: RealGroup,
): ConformanceMLSGroup['buildHubHandover'] {
  return async (handover) => {
    const member = group.members[0]
    const peer = member?.peer
    if (peer == null || member == null) throw new Error('Missing independent member')
    const result = await commitHubHandover({ group: group.committer.handle, handover })
    group.committer.handle = result.newGroup
    await peer.process(result.commitMessage)
    return { commit: result.commitMessage, context: { senderDID: group.committer.identity.id } }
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
    return {
      commit: encode(mlsMessageEncoder, result.commit),
      context: { senderDID: member.identity.id },
    }
  }
}
