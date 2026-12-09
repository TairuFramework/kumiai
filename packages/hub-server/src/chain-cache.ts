import type { ChainView, HubStore, TopicBinding } from '@kumiai/hub-protocol'
import { NodeUnknownError } from '@kumiai/hub-protocol'

export type ChainCache = {
  binding(topicID: string): Promise<TopicBinding | null>
  view(chainID: string): Promise<ChainView>
}

export function createChainCache({ store }: { store: HubStore }): ChainCache {
  const bindings = new Map<string, TopicBinding>()
  const views = new Map<string, ChainView>()
  return {
    async binding(topicID) {
      const cached = bindings.get(topicID)
      if (cached !== undefined) return cached
      const binding = await store.getTopicBinding({ topicID })
      if (binding !== null) bindings.set(topicID, binding)
      return binding
    },
    async view(chainID) {
      const version = await store.getChainVersion({ chainID })
      if (version === null) throw new NodeUnknownError(`Unknown chain ${chainID}`)
      const cached = views.get(chainID)
      if (cached !== undefined && cached.chain.version === version) return cached
      const view = await store.getChainView({ chainID })
      if (view === null) throw new NodeUnknownError(`Unknown chain ${chainID}`)
      views.set(chainID, view)
      return view
    },
  }
}
