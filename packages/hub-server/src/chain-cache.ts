import type { ChainView, HubStore, TopicBinding } from '@kumiai/hub-protocol'
import { NodeUnknownError } from '@kumiai/hub-protocol'

export type ChainCache = {
  binding(topicID: string): Promise<TopicBinding | null>
  view(chainID: string, knownVersion?: number): Promise<ChainView>
}

export function createChainCache({
  store,
  maxViews = 256,
}: {
  store: HubStore
  maxViews?: number
}): ChainCache {
  if (!Number.isSafeInteger(maxViews) || maxViews < 1)
    throw new RangeError('maxViews must be a positive safe integer')
  const bindings = new Map<string, TopicBinding>()
  const views = new Map<string, ChainView>()
  const loading = new Map<string, Map<number, Promise<ChainView>>>()
  return {
    async binding(topicID) {
      const cached = bindings.get(topicID)
      if (cached !== undefined) return cached
      const binding = await store.getTopicBinding({ topicID })
      if (binding !== null) bindings.set(topicID, binding)
      return binding
    },
    async view(chainID, knownVersion) {
      const version = knownVersion ?? (await store.getChainVersion({ chainID }))
      if (version === null) throw new NodeUnknownError(`Unknown chain ${chainID}`)
      const cached = views.get(chainID)
      if (cached !== undefined && cached.chain.version === version) {
        views.delete(chainID)
        views.set(chainID, cached)
        return cached
      }
      let versions = loading.get(chainID)
      if (versions === undefined) {
        versions = new Map()
        loading.set(chainID, versions)
      }
      const pending = versions.get(version)
      if (pending !== undefined) return pending
      const load = (async () => {
        const view = await store.getChainView({ chainID })
        if (view === null) throw new NodeUnknownError(`Unknown chain ${chainID}`)
        const current = views.get(chainID)
        if (current === undefined || current.chain.version <= view.chain.version) {
          views.delete(chainID)
          views.set(chainID, view)
          if (views.size > maxViews) {
            const oldest = views.keys().next()
            if (!oldest.done) views.delete(oldest.value)
          }
        }
        return view
      })()
      versions.set(version, load)
      try {
        return await load
      } finally {
        versions.delete(version)
        if (versions.size === 0) loading.delete(chainID)
      }
    },
  }
}
