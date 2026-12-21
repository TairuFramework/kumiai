import type { HubStore } from '@kumiai/hub-protocol'
import { StaleViewError } from '@kumiai/hub-protocol'
import type { Now } from '@sozai/runtime'

import { type AuthorizeHook, normalizeAuthorizeDecision } from './authorize.js'
import { type ChainLayer, createChainLayer } from './chain.js'
import { type ChainCache, createChainCache } from './chain-cache.js'
import type { HubStoreErrorEvent } from './handlers.js'
import type { HubClientRegistry } from './registry.js'

export type CanWakeParams = { did: string; topicID: string; sequenceID: string }
export type TopicPolicy = {
  cache: ChainCache
  chain: ChainLayer
  authorize: AuthorizeHook
  canWake(params: CanWakeParams): Promise<boolean>
}
export type CreateTopicPolicyParams = {
  serverDID: string
  store: HubStore
  registry: HubClientRegistry
  now?: Now
  authorize?: AuthorizeHook
  reportStoreError: (event: HubStoreErrorEvent) => void
}

export function createTopicPolicy(params: CreateTopicPolicyParams): TopicPolicy {
  const { store, registry, reportStoreError } = params
  const cache = createChainCache({ store })
  const chain = createChainLayer({
    store,
    cache,
    serverDID: params.serverDID,
    onProved: ({ did, chainID }) => registry.onProved(did, chainID),
    now: params.now ?? (() => Math.floor(Date.now() / 1000)),
  })
  const authorize: AuthorizeHook = params.authorize ?? (() => true)
  async function canWake({ did, topicID, sequenceID }: CanWakeParams): Promise<boolean> {
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const allowed = await chain.authorizeRead({ action: 'receive/deliver', did, topicID })
        if (allowed.kind === 'unbound')
          return normalizeAuthorizeDecision(
            await authorize({ action: 'receive/deliver', did, topicID }),
          ).allow
        if (allowed.kind !== 'bound') return false
        try {
          const pending = await store.fetchPending({
            recipientDID: did,
            chainID: allowed.read.chainID,
            expect: allowed.read.expect,
            from: sequenceID,
            limit: 1,
          })
          return pending.messages.some((message) => message.sequenceID === sequenceID)
        } catch (error) {
          reportStoreError({ method: 'wake', did, error })
          if (!(error instanceof StaleViewError)) return false
        }
      }
    } catch (error) {
      reportStoreError({ method: 'wake', did, error })
    }
    return false
  }
  return { cache, chain, authorize, canWake }
}
