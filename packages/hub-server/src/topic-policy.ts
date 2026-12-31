import type { HubStore } from '@kumiai/hub-protocol'
import { discoveryTopic, HubErrors } from '@kumiai/hub-protocol'
import { createRuntime, type Now, type Runtime } from '@sozai/runtime'

import type { AuthorizeDecision, AuthorizeRequest } from './authorize.js'
import { type AuthorizeHook, normalizeAuthorizeDecision } from './authorize.js'
import { type ChainLayer, createChainLayer } from './chain.js'
import { type ChainCache, createChainCache } from './chain-cache.js'
import type { DiscoveryOptions } from './discovery.js'
import type { HubStoreErrorEvent } from './handlers.js'
import type { HubClientRegistry } from './registry.js'

export type CanWakeParams = { did: string; topicID: string; sequenceID: string }
export type DiscoveryClass =
  { kind: 'none' } | { kind: 'owner' } | { kind: 'other'; ownerDID: string }
export type TopicPolicy = {
  classify(params: { did: string; topicID: string }): Promise<DiscoveryClass>
  authorizeUnbound(params: AuthorizeRequest): Promise<AuthorizeDecision>
  cache: ChainCache
  chain: ChainLayer
  authorize: AuthorizeHook
  canWake(params: CanWakeParams): Promise<boolean>
}
export type CreateTopicPolicyParams = {
  serverDID: string
  store: HubStore
  registry: HubClientRegistry
  runtime?: Runtime
  now?: Now
  discovery?: DiscoveryOptions
  authorize?: AuthorizeHook
  reportStoreError: (event: HubStoreErrorEvent) => void
}

export function createTopicPolicy(params: CreateTopicPolicyParams): TopicPolicy {
  const { store, registry, reportStoreError, runtime = createRuntime() } = params
  const cache = createChainCache({ store })
  const chain = createChainLayer({
    store,
    cache,
    serverDID: params.serverDID,
    onProved: ({ did, chainID }) => registry.onProved(did, chainID),
    now: params.now ?? (() => Math.floor(runtime.now() / 1000)),
  })
  const authorize: AuthorizeHook =
    params.authorize ??
    ((request) =>
      !['publish', 'subscribe', 'topic/fetch', 'receive/deliver'].includes(request.action))
  async function classify({
    did,
    topicID,
  }: {
    did: string
    topicID: string
  }): Promise<DiscoveryClass> {
    if (params.discovery === undefined) return { kind: 'none' }
    if (topicID === discoveryTopic(did)) return { kind: 'owner' }
    const ownerDID = await store.getDiscoveryOwner({ topicID })
    return ownerDID === null ? { kind: 'none' } : { kind: 'other', ownerDID }
  }
  async function authorizeUnbound(request: AuthorizeRequest): Promise<AuthorizeDecision> {
    if (!('topicID' in request)) return normalizeAuthorizeDecision(await authorize(request))
    const discovery = await classify({ did: request.did, topicID: request.topicID })
    return discovery.kind === 'none'
      ? normalizeAuthorizeDecision(await authorize(request))
      : { allow: discovery.kind === 'owner' }
  }
  async function canWake({ did, topicID, sequenceID }: CanWakeParams): Promise<boolean> {
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        const allowed = await chain.authorizeRead({ action: 'receive/deliver', did, topicID })
        if (allowed.kind === 'unbound')
          return normalizeAuthorizeDecision(
            await authorizeUnbound({ action: 'receive/deliver', did, topicID }),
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
          if (!HubErrors.isDirect(error, 'STALE_VIEW')) return false
        }
      }
    } catch (error) {
      reportStoreError({ method: 'wake', did, error })
    }
    return false
  }
  return { cache, chain, authorize, classify, authorizeUnbound, canWake }
}
