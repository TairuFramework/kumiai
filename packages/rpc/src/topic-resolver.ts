import { deriveBoundTopicID } from '@kumiai/hub-chain'

export type TopicResolver = { resolve(tag: string): string }

export function createTopicResolver(params: { chainID: Uint8Array | null }): TopicResolver {
  const chainID = params.chainID?.slice() ?? null
  return {
    resolve: (tag) => (chainID == null ? tag : deriveBoundTopicID({ chainID, tag })),
  }
}
