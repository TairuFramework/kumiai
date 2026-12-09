import {
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import { type HubStore, NodeUnknownError } from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { describe, expect, test } from 'vitest'

import { createChainLayer } from '../src/chain.js'
import { createChainCache } from '../src/chain-cache.js'
import { createMemoryStore } from '../src/memoryStore.js'

async function setup({
  seed = 1,
  base = createMemoryStore(),
}: {
  seed?: number
  base?: HubStore
} = {}) {
  const calls = { view: 0, version: 0, binding: 0 }
  const store: HubStore = {
    ...base,
    async getChainView(params) {
      calls.view++
      return base.getChainView(params)
    },
    async getChainVersion(params) {
      calls.version++
      return base.getChainVersion(params)
    },
    async getTopicBinding(params) {
      calls.binding++
      return base.getTopicBinding(params)
    },
  }
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const root = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 1))
  const child = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 2))
  const chainBytes = deriveChainID(genesisKey.publicKey)
  const chainID = toB64U(chainBytes)
  const layer = createChainLayer({ store, serverDID: 'did:key:hub', now: () => 0, onProved() {} })
  await layer.register({
    did: 'did:key:alice',
    genesisKey: genesisKey.publicKey,
    genesis: encodeSignedHubStatement(
      signHubStatement({
        statement: {
          kind: 'genesis',
          chainID: chainBytes,
          rootEpoch: 0,
          rootKey: root.publicKey,
          rendezvousKey: child.publicKey,
          initialControllerKey: null,
          commitTag: toB64U(new Uint8Array(32).fill(seed + 3)),
          rendezvousTag: toB64U(new Uint8Array(32).fill(seed + 4)),
        },
        secretKey: genesisKey.secretKey,
      }),
    ),
  })
  const info = await base.getChain({ chainID })
  if (info === null) throw new Error('Expected registered chain')
  await base.recordProof({ chainID, did: 'did:key:alice', nodeID: info.chain.rootID })
  const cache = createChainCache({ store })
  return { store, calls, cache, chainID, chainBytes, layer, root, child, info }
}

describe('chain cache', () => {
  test('checks the version on every view read and reuses an unchanged view', async () => {
    const { cache, calls, chainID } = await setup()
    const first = await cache.view(chainID)
    expect(await cache.view(chainID)).toBe(first)
    expect(calls).toMatchObject({ view: 1, version: 2 })
  })

  test('shares an in-flight view load for the same chain and version', async () => {
    const { store, calls, chainID } = await setup()
    const cache = createChainCache({ store })
    const results = await Promise.all(Array.from({ length: 10 }, () => cache.view(chainID)))
    expect(calls.view).toBe(1)
    expect(results.every((view) => view === results[0])).toBe(true)
  })

  test('evicts the least recently used chain view', async () => {
    const { store, calls, chainID } = await setup()
    const second = await setup({ base: store, seed: 11 })
    const third = await setup({ base: store, seed: 21 })
    const cache = createChainCache({ store, maxViews: 2 })
    const first = await cache.view(chainID)
    await cache.view(second.chainID)
    expect(await cache.view(chainID)).toBe(first)
    await cache.view(third.chainID)
    expect(await cache.view(chainID)).toBe(first)
    await cache.view(second.chainID)
    expect(calls.view).toBe(4)
  })

  test('reloads the view after an accepted rotation', async () => {
    const { cache, calls, chainID, chainBytes, layer, root, child, store, info } = await setup()
    const first = await cache.view(chainID)
    const rotation = encodeSignedHubStatement(
      signHubStatement({
        statement: {
          kind: 'rotation',
          chainID: chainBytes,
          parent: deriveNodeID({ chainID: chainBytes, publicKey: root.publicKey }),
          epoch: 1,
          childKey: child.publicKey,
          committerDID: 'did:key:alice',
          commitTopic: info.chain.commitTopicID,
          expectedHead: null,
          publishID: 'rotation',
          handover: null,
        },
        secretKey: root.secretKey,
      }),
    )
    const auth = await layer.authorizePublish({
      did: 'did:key:alice',
      topicID: info.chain.commitTopicID,
      binding: { chainID, kind: 'commit' },
      rotation,
      expectedHead: null,
      publishID: 'rotation',
    })
    if (!auth.bound) throw new Error('Expected bound authorisation')
    await store.publish({
      senderDID: 'did:key:alice',
      topicID: info.chain.commitTopicID,
      payload: rotation,
      publishID: 'rotation',
      expectedHead: null,
      chain: auth.chain,
    })
    const second = await cache.view(chainID)
    expect(first.nodes.size).toBe(1)
    expect(
      second.nodes.has(toB64U(deriveNodeID({ chainID: chainBytes, publicKey: child.publicKey }))),
    ).toBe(true)
    expect(calls).toMatchObject({ view: 2, version: 3 })
  })

  test('never caches unbound topics and sees a subsequent binding', async () => {
    const { cache, calls, store, chainID } = await setup()
    const topicID = 'new-member-topic'
    expect(await cache.binding(topicID)).toBeNull()
    expect(await cache.binding(topicID)).toBeNull()
    expect(calls.binding).toBe(2)
    await store.bindTopics({ chainID, did: 'did:key:alice', topicIDs: [topicID] })
    expect(await cache.binding(topicID)).toEqual({ chainID, kind: 'member' })
    expect(calls.binding).toBe(3)
  })

  test('caches a bound topic', async () => {
    const { cache, calls, chainID, info } = await setup()
    const topicID = info.chain.commitTopicID
    expect(await cache.binding(topicID)).toEqual({ chainID, kind: 'commit' })
    expect(await cache.binding(topicID)).toEqual({ chainID, kind: 'commit' })
    expect(calls.binding).toBe(1)
  })

  test('rejects an unknown chain', async () => {
    const { cache } = await setup()
    await expect(cache.view('unknown')).rejects.toBeInstanceOf(NodeUnknownError)
  })
})
