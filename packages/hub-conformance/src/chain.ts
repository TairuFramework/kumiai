import {
  deriveBoundTopicID,
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeRecord, ChainRecord, HubStore } from '@kumiai/hub-protocol'
import {
  ChainExistsError,
  NodeUnknownError,
  ProofRequiredError,
  StaleEpochError,
  SupersededError,
  TopicInUseError,
} from '@kumiai/hub-protocol'
import { describe, expect, test } from 'vitest'

export type HubChainConformanceParams = {
  createStore(): HubStore | Promise<HubStore>
}

function fixture(seed = 1): {
  chain: ChainRecord
  root: ChainNodeRecord
  topicIDs: [string, string, string, string]
} {
  const genesisKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
  const key = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 1)).publicKey
  const rendezvousKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 2)).publicKey
  const controllerKey = hubKeyPairFromSeed(new Uint8Array(32).fill(seed + 3)).publicKey
  const chainID = deriveChainID(genesisKey.publicKey)
  const commitTag = btoa(String.fromCharCode(...new Uint8Array(32).fill(4))).replaceAll('=', '')
  const rendezvousTag = btoa(String.fromCharCode(...new Uint8Array(32).fill(5))).replaceAll('=', '')
  const topicIDs: [string, string, string, string] = [
    deriveBoundTopicID({ chainID, tag: commitTag }),
    deriveBoundTopicID({ chainID, tag: rendezvousTag }),
    deriveBoundTopicID({
      chainID,
      tag: btoa(String.fromCharCode(...new Uint8Array(32).fill(6))).replaceAll('=', ''),
    }),
    deriveBoundTopicID({
      chainID,
      tag: btoa(String.fromCharCode(...new Uint8Array(32).fill(7))).replaceAll('=', ''),
    }),
  ]
  const rootID = btoa(String.fromCharCode(...deriveNodeID({ chainID, publicKey: key })))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '')
  const chain: ChainRecord = {
    chainID: btoa(String.fromCharCode(...chainID))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', ''),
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
    handover: null,
    handoverKey: null,
    state: 'live',
    adoptedChild: null,
  }
  return { chain, root, topicIDs }
}

const DID = 'did:key:alice'

export function testHubChainConformance({ createStore }: HubChainConformanceParams): void {
  describe('HubStore chain conformance', () => {
    test('registers once and is idempotent', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
      expect(await store.registerChain({ chain, root })).toBe('registered')
      expect(await store.registerChain({ chain: structuredClone(chain), root })).toBe('existing')
      expect(await store.getChain({ chainID: chain.chainID })).toEqual({
        chain,
        handovers: [],
        controllerKey: chain.controllerKey,
      })
      expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toEqual(root)
      for (const [topicID, kind] of [
        [chain.commitTopicID, 'commit'],
        [chain.rendezvousTopicID, 'rendezvous'],
      ] as const) {
        expect(await store.getTopicBinding({ topicID })).toEqual({ chainID: chain.chainID, kind })
      }
    })

    test('refuses a different genesis for an existing chain', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      await expect(
        store.registerChain({ chain: { ...chain, genesis: fixture(10).chain.genesis }, root }),
      ).rejects.toThrow(ChainExistsError)
      expect((await store.getChain({ chainID: chain.chainID }))?.chain).toEqual(chain)
    })

    for (const occupied of ['messages', 'subscribers', 'binding'] as const) {
      test(`refuses a topic that already ${occupied === 'messages' ? 'holds messages' : occupied === 'subscribers' ? 'has subscribers' : 'has a binding'}`, async () => {
        const store = await createStore()
        const { chain, root } = fixture()
        if (occupied === 'messages')
          await store.publish({
            senderDID: DID,
            topicID: chain.commitTopicID,
            payload: new Uint8Array([1]),
            retain: 'log',
          })
        if (occupied === 'subscribers')
          await store.subscribe({ subscriberDID: DID, topicID: chain.commitTopicID })
        if (occupied === 'binding') {
          const other = fixture(10)
          await store.registerChain({
            ...other,
            chain: { ...other.chain, commitTopicID: chain.commitTopicID },
          })
        }
        await expect(store.registerChain({ chain, root })).rejects.toThrow(TopicInUseError)
        expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
        expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toBeNull()
        expect(await store.getTopicBinding({ topicID: chain.rendezvousTopicID })).toBeNull()
      })
    }

    test('a conflict on the second genesis topic binds neither', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.subscribe({ subscriberDID: DID, topicID: chain.rendezvousTopicID })
      await expect(store.registerChain({ chain, root })).rejects.toThrow(TopicInUseError)
      expect(await store.getTopicBinding({ topicID: chain.commitTopicID })).toBeNull()
      expect(await store.getChain({ chainID: chain.chainID })).toBeNull()
      expect(await store.getNode({ chainID: chain.chainID, nodeID: root.nodeID })).toBeNull()
    })

    test('binds only for a live proof', async () => {
      const store = await createStore()
      const { chain, root, topicIDs } = fixture()
      await store.registerChain({ chain, root })
      const input = { chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }
      await expect(store.bindTopics(input)).rejects.toThrow(ProofRequiredError)
      await store.recordRendezvousProof({ chainID: chain.chainID, did: DID })
      await expect(store.bindTopics(input)).rejects.toThrow(ProofRequiredError)
      expect(
        await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID }),
      ).toEqual({ node: root.nodeID, live: true, adoptedChild: null })
      await store.bindTopics(input)
      await store.bindTopics(input)
      await store.bindTopics({ ...input, topicIDs: [chain.commitTopicID] })
      expect(await store.getTopicBinding({ topicID: chain.commitTopicID })).toEqual({
        chainID: chain.chainID,
        kind: 'commit',
      })
      for (const topicID of input.topicIDs)
        expect(await store.getTopicBinding({ topicID })).toEqual({
          chainID: chain.chainID,
          kind: 'member',
        })
    })

    for (const state of ['superseded', 'dead'] as const) {
      test(`refuses binding at a ${state} proof node`, async () => {
        const store = await createStore()
        const { chain, root, topicIDs } = fixture()
        await store.registerChain({ chain, root: { ...root, state } })
        expect(
          (await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })).live,
        ).toBe(false)
        await expect(
          store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }),
        ).rejects.toThrow(state === 'dead' ? SupersededError : StaleEpochError)
        expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toBeNull()
      })
    }

    for (const occupied of ['messages', 'subscribers'] as const) {
      test(`a batch bind with one conflicting topic binds none (${occupied})`, async () => {
        const store = await createStore()
        const { chain, root, topicIDs } = fixture()
        await store.registerChain({ chain, root })
        await store.recordProof({ chainID: chain.chainID, did: DID, nodeID: root.nodeID })
        if (occupied === 'messages')
          await store.publish({
            senderDID: DID,
            topicID: topicIDs[3],
            payload: new Uint8Array([1]),
            retain: 'log',
          })
        else await store.subscribe({ subscriberDID: DID, topicID: topicIDs[3] })
        await expect(
          store.bindTopics({ chainID: chain.chainID, did: DID, topicIDs: topicIDs.slice(2) }),
        ).rejects.toThrow(TopicInUseError)
        expect(await store.getTopicBinding({ topicID: topicIDs[2] })).toBeNull()
      })
    }

    test('refuses binding a topic of another chain', async () => {
      const store = await createStore()
      const first = fixture()
      const second = fixture(10)
      await store.registerChain(first)
      await store.registerChain(second)
      await store.recordProof({ chainID: first.chain.chainID, did: DID, nodeID: first.root.nodeID })
      await expect(
        store.bindTopics({
          chainID: first.chain.chainID,
          did: DID,
          topicIDs: [first.topicIDs[2], second.chain.commitTopicID],
        }),
      ).rejects.toThrow(TopicInUseError)
      expect(await store.getTopicBinding({ topicID: first.topicIDs[2] })).toBeNull()
    })

    test('records first, latest and historical proof nodes', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      const input = { chainID: chain.chainID, did: DID }
      await store.registerChain({ chain, root })
      expect(await store.getProof(input)).toBeNull()
      await store.recordRendezvousProof(input)
      expect(await store.getProof(input)).toEqual({
        ...input,
        firstNode: null,
        latestNode: null,
        rendezvous: true,
      })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      await store.recordProof({ ...input, nodeID: root.nodeID })
      await store.recordRendezvousProof(input)
      expect(await store.getProof(input)).toEqual({
        ...input,
        firstNode: root.nodeID,
        latestNode: root.nodeID,
        rendezvous: true,
      })
      expect(await store.getProof({ ...input, did: 'did:key:bob' })).toBeNull()
    })

    test('rejects a proof for an unknown node', async () => {
      const store = await createStore()
      const { chain, root } = fixture()
      await store.registerChain({ chain, root })
      const input = { chainID: chain.chainID, did: DID }
      await expect(
        store.recordProof({ ...input, nodeID: fixture(10).root.nodeID }),
      ).rejects.toThrow(NodeUnknownError)
      expect(await store.getProof(input)).toBeNull()
      expect(
        await store.getNode({ chainID: fixture(10).chain.chainID, nodeID: root.nodeID }),
      ).toBeNull()
    })
  })
}
