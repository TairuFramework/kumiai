import {
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import {
  type ChainNodeRecord,
  type FetchResult,
  type HubStore,
  NodeUnknownError,
} from '@kumiai/hub-protocol'
import { toB64U } from '@sozai/codec'
import { describe, expect, test, vi } from 'vitest'

import { createChainLayer } from '../src/chain.js'
import { createChainCache } from '../src/chain-cache.js'
import { createHandlers } from '../src/handlers.js'
import { createMemoryStore } from '../src/memoryStore.js'
import { ReceiveCredit, ReceivePump } from '../src/receive-pump.js'
import { HubClientRegistry } from '../src/registry.js'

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
  test('ordinary reads do not materialise trees or H', async () => {
    const did = 'did:key:alice'
    const { store, calls, chainID, chainBytes, info, root } = await setup({
      base: createMemoryStore({ maxDepth: 10_000 }),
    })
    const topicID = 'bounded-member-topic'
    await store.bindTopics({ chainID, did, topicIDs: [topicID] })
    await store.subscribe({ subscriberDID: did, topicID, chain: { chainID, kind: 'member' } })
    const removalTopicID = 'bounded-removal-topic'
    await store.bindTopics({ chainID, did, topicIDs: [removalTopicID] })
    await store.subscribe({
      subscriberDID: did,
      topicID: removalTopicID,
      chain: { chainID, kind: 'member' },
    })
    let head: string | null = null
    const addNode = async (index: number) => {
      const seed = new Uint8Array(32)
      new DataView(seed.buffer).setUint32(0, index)
      const child = hubKeyPairFromSeed(seed)
      const nodeID = toB64U(deriveNodeID({ chainID: chainBytes, publicKey: child.publicKey }))
      const publishID = `rotation-${index}`
      const rotation = encodeSignedHubStatement(
        signHubStatement({
          statement: {
            kind: 'rotation',
            chainID: chainBytes,
            parent: deriveNodeID({ chainID: chainBytes, publicKey: root.publicKey }),
            epoch: 1,
            childKey: child.publicKey,
            committerDID: did,
            commitTopic: info.chain.commitTopicID,
            expectedHead: head,
            publishID,
            handover: null,
          },
          secretKey: root.secretKey,
        }),
      )
      const node: ChainNodeRecord = {
        chainID,
        nodeID,
        key: child.publicKey,
        epoch: 1,
        parentID: info.chain.rootID,
        committerDID: did,
        publishID,
        acceptedSeq: null,
        rotation,
        delegation: null,
        handover: null,
        handoverKey: null,
        state: 'live',
        adoptedChild: null,
      }
      const result = await store.publish({
        senderDID: did,
        topicID: info.chain.commitTopicID,
        payload: rotation,
        publishID,
        expectedHead: head,
        chain: {
          kind: 'rotation',
          chainID,
          parentID: info.chain.rootID,
          child: node,
          delegationNonce: null,
        },
      })
      head = result.sequenceID
      return nodeID
    }
    const heldNodeID = await addNode(0)
    const holder = 'did:key:holder'
    await store.recordProof({ chainID, did: holder, nodeID: heldNodeID })
    const rootWriter = 'did:key:root-writer'
    await store.recordProof({ chainID, did: rootWriter, nodeID: info.chain.rootID })
    const counts = new Map<string, number>()
    const summaries = vi.spyOn(store, 'getProof')
    const nodes = vi.spyOn(store, 'getNode')
    const pages = vi.spyOn(store, 'fetchTopic')
    const pending = vi.spyOn(store, 'fetchPending')
    let proven = 1
    let oldest: string | undefined
    for (const nodeCount of [10, 100, 1000]) {
      let nodeID = info.chain.rootID
      while (proven < nodeCount) {
        nodeID = await addNode(proven)
        await store.recordProof({ chainID, did, nodeID })
        proven++
      }
      expect(await store.getProof({ chainID, did })).toEqual({
        chainID,
        did,
        epochProven: true,
        rendezvous: false,
        revision: nodeCount,
      })
      const before = await store.fetchTopic({
        subscriberDID: did,
        topicID,
        read: {
          chainID,
          expect: {
            version: (await store.getChainVersion({ chainID })) ?? 0,
            proof: { did, revision: nodeCount },
          },
        },
        limit: 0,
      })
      for (let index = 0; index < nodeCount; index++) {
        await store.publish({
          senderDID: holder,
          topicID,
          payload: new Uint8Array([0]),
          retain: 'log',
          chain: { kind: 'member', chainID, nodeID: heldNodeID },
        })
      }
      const visible: Array<string> = []
      const writer = `did:key:writer-${nodeCount}`
      await store.recordProof({ chainID, did: writer, nodeID })
      for (let index = 0; index < 52; index++) {
        const result = await store.publish({
          senderDID: index % 2 === 0 ? writer : rootWriter,
          topicID,
          payload: new Uint8Array([1]),
          retain: 'log',
          chain: { kind: 'member', chainID, nodeID: index % 2 === 0 ? nodeID : info.chain.rootID },
        })
        visible.push(result.sequenceID)
      }
      oldest ??= visible[0]
      for (const mode of ['union', 'exact', 'metadata', 'pending']) {
        const handlers = createHandlers({
          store,
          registry: new HubClientRegistry(),
          serverDID: 'did:key:hub',
        })
        const cache = createChainCache({ store })
        for (const warmth of ['cold', 'warm']) {
          calls.view = 0
          summaries.mockClear()
          nodes.mockClear()
          pages.mockClear()
          pending.mockClear()
          if (mode === 'pending') {
            const done = Promise.withResolvers<void>()
            let active = true
            const delivered: Array<string> = []
            const credit = new ReceiveCredit({
              frames: 10,
              bytes: 1000,
              timeout: 1000,
              onTimeout: () => done.reject(new Error('Unexpected credit wait')),
            })
            const pump = new ReceivePump({
              store,
              cache,
              did,
              chainID,
              credit,
              bytes: () => 1,
              active: () => active,
              report: done.reject,
              finish: () => done.reject(new Error('Unexpected pump finish')),
              write: async (message) => {
                delivered.push(message.sequenceID)
                if (delivered.length === 2) {
                  active = false
                  done.resolve()
                }
              },
            })
            try {
              pump.trigger()
              await done.promise
              expect(delivered).toEqual(visible.slice(0, 2))
              expect(delivered).toHaveLength(2)
              expect(pending).toHaveBeenCalledTimes(1)
              expect(pending.mock.calls[0]?.[0].limit).toBe(50)
              const page: FetchResult = await pending.mock.results[0]?.value
              expect(page?.messages.map((message) => message.sequenceID)).toEqual(
                visible.slice(0, 50),
              )
              expect(page?.messages).toHaveLength(50)
              expect(page).toMatchObject({ cursor: visible[49], hasMore: true })
            } finally {
              active = false
              credit.close()
            }
          } else {
            const requestedLimit = 2
            const exactPage = await handlers['hub/v1/topic/fetch']({
              param: {
                topicID,
                after: mode === 'metadata' ? visible.at(-1) : (before.head ?? undefined),
                limit: requestedLimit,
                ...(mode === 'exact' ? { node: nodeID } : {}),
              },
              message: { payload: { iss: did } },
            } as never)
            if (mode !== 'metadata') expect(exactPage.messages).toHaveLength(requestedLimit)
            expect(exactPage.messages.map((message) => message.sequenceID)).toEqual(
              mode === 'metadata'
                ? []
                : mode === 'exact'
                  ? [visible[0], visible[2]]
                  : visible.slice(0, 2),
            )
            expect(exactPage).toMatchObject({
              head: mode === 'exact' ? visible[50] : visible[51],
              oldest: mode === 'exact' ? visible[0] : oldest,
              gap: false,
            })
          }
          expect([calls.view, nodes.mock.calls.length]).toEqual([0, 0])
          const key = `${warmth}:${mode}`
          const count =
            summaries.mock.calls.length + pages.mock.calls.length + pending.mock.calls.length
          const queryCountAt10 = counts.get(key) ?? count
          counts.set(key, queryCountAt10)
          const queryCountAt1000 = count
          expect(queryCountAt1000).toBe(queryCountAt10)
        }
      }
      await store.ack({ recipientDID: did, sequenceIDs: visible })
      const removals: Array<string> = []
      for (const [senderDID, removedNodeID] of [
        [writer, nodeID],
        [rootWriter, info.chain.rootID],
        [holder, heldNodeID],
      ] as const) {
        const result = await store.publish({
          senderDID,
          topicID: removalTopicID,
          payload: new Uint8Array([1]),
          retain: 'log',
          chain: { kind: 'member', chainID, nodeID: removedNodeID },
        })
        removals.push(result.sequenceID)
      }
      await store.trim({ topicID: removalTopicID, before: `${removals[2]}0` })
      for (const exact of [false, true]) {
        const handlers = createHandlers({
          store,
          registry: new HubClientRegistry(),
          serverDID: 'did:key:hub',
        })
        for (const warmth of ['cold', 'warm']) {
          calls.view = 0
          summaries.mockClear()
          nodes.mockClear()
          pages.mockClear()
          pending.mockClear()
          const page = await handlers['hub/v1/topic/fetch']({
            param: {
              topicID: removalTopicID,
              after: warmth === 'cold' ? removals[0] : removals[1],
              limit: 1,
              ...(exact ? { node: nodeID } : {}),
            },
            message: { payload: { iss: did } },
          } as never)
          expect(page).toMatchObject({
            messages: [],
            head: exact ? removals[0] : removals[1],
            oldest: null,
            gap: warmth === 'cold' && !exact,
          })
          expect([calls.view, nodes.mock.calls.length]).toEqual([0, 0])
          const key = `${warmth}:removals-${exact}`
          const count =
            summaries.mock.calls.length + pages.mock.calls.length + pending.mock.calls.length
          const queryCountAt10 = counts.get(key) ?? count
          counts.set(key, queryCountAt10)
          expect(count).toBe(queryCountAt10)
        }
      }
    }
  })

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
