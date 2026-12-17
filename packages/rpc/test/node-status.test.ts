import {
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus, StoredMessage, TopicBinding } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import type { HubGroupIdentity } from '../src/hub-activation.js'
import { inspectAnchoredCommit } from '../src/node-status.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'

test.each([
  ['10', '20'],
  ['20', '10'],
])(
  'authenticated status defeats sibling position ordering (candidate %s, installed %s)',
  async (candidatePosition) => {
    const key = (seed: number) => hubKeyPairFromSeed(new Uint8Array(32).fill(seed))
    const chainID = deriveChainID(key(1).publicKey)
    const node = (seed: number) => toB64U(deriveNodeID({ chainID, publicKey: key(seed).publicKey }))
    const identity: HubGroupIdentity = {
      anchor: { genesisKey: key(1).publicKey, initialControllerKey: null },
      chainID: toB64U(chainID),
      commitTag: 'commit',
      commitTopicID: toB64U(new Uint8Array(32).fill(8)),
      rendezvousTag: 'rendezvous',
      rendezvousTopicID: 'rendezvous-topic',
    }
    let parent: ChainNodeStatus = {
      nodeID: node(2),
      state: 'superseded',
      adoptedChild: node(4),
      head: null,
    }
    let child: ChainNodeStatus = { nodeID: node(3), state: 'dead', adoptedChild: null, head: null }
    const info = vi.fn(async ({ nodes = [] }: { nodes?: Array<string> }) => ({
      genesis: adoptionGenesis(),
      controllerKey: null,
      controllerIndex: 0,
      controllerSeq: 0,
      handovers: [],
      nodes: nodes.map((nodeID) => (nodeID === parent.nodeID ? parent : child)),
    }))
    const chain: HubChainCapability = {
      audience: 'did:key:hub',
      info,
      async register() {
        throw new Error('unexpected register')
      },
      async bind() {
        throw new Error('unexpected bind')
      },
      async prove() {
        throw new Error('unexpected prove')
      },
      async control() {
        throw new Error('unexpected control')
      },
    }
    const rotation = (params: { parent?: string; topic?: string; chain?: Uint8Array } = {}) =>
      encodeSignedHubStatement(
        signHubStatement({
          secretKey: key(2).secretKey,
          statement: {
            kind: 'rotation',
            chainID: params.chain ?? chainID,
            parent:
              params.parent == null
                ? deriveNodeID({ chainID, publicKey: key(2).publicKey })
                : new Uint8Array(32),
            epoch: 1,
            childKey: key(3).publicKey,
            committerDID: 'did:key:sender',
            commitTopic: params.topic ?? identity.commitTopicID,
            expectedHead: null,
            publishID: 'publish',
            handover: null,
          },
        }),
      )
    const binding: TopicBinding = { chainID: identity.chainID, kind: 'commit' }
    const message: StoredMessage = {
      sequenceID: candidatePosition,
      logPosition: candidatePosition,
      senderDID: 'did:key:sender',
      topicID: identity.commitTopicID,
      nodeID: node(2),
      payload: new Uint8Array(),
      transition: { rotation: rotation(), handover: null, delegation: null },
    }
    for (const state of ['dead', 'live', null] as const) {
      child = { ...child, state }
      await expect(inspectAnchoredCommit({ message, binding, identity, chain })).resolves.toEqual({
        parent: {
          nodeID: node(2),
          state: 'superseded',
          adoptedChild: node(4),
          head: null,
        },
        child: { nodeID: node(3), state, adoptedChild: null, head: null },
      })
    }
    for (const state of ['live', 'superseded', null] as const) {
      child = { ...child, state, adoptedChild: state === 'superseded' ? node(6) : null }
      parent = { ...parent, state: 'live', adoptedChild: null }
      await expect(inspectAnchoredCommit({ message, binding, identity, chain })).resolves.toEqual({
        parent,
        child,
      })
    }
    for (const refused of [
      undefined,
      { chainID: identity.chainID, kind: 'rendezvous' as const },
      { chainID: node(5), kind: 'commit' as const },
    ]) {
      info.mockClear()
      await expect(
        inspectAnchoredCommit({
          message: { ...message, binding },
          binding: refused,
          identity,
          chain,
        }),
      ).rejects.toThrow('Commit envelope differs')
      expect(info).not.toHaveBeenCalled()
    }
    const malformed = [
      { ...message, topicID: 'other' },
      { ...message, nodeID: node(5) },
      { ...message, nodeID: null },
      { ...message, transition: undefined },
      {
        ...message,
        transition: {
          ...message.transition,
          rotation: rotation({ parent: 'other' }),
          handover: null,
          delegation: null,
        },
      },
      {
        ...message,
        transition: { rotation: rotation({ topic: node(8) }), handover: null, delegation: null },
      },
      {
        ...message,
        transition: {
          rotation: rotation({ chain: new Uint8Array(32) }),
          handover: null,
          delegation: null,
        },
      },
    ]
    for (const candidate of malformed) {
      info.mockClear()
      await expect(
        inspectAnchoredCommit({ message: candidate, binding, identity, chain }),
      ).rejects.toThrow()
      expect(info).not.toHaveBeenCalled()
    }
    info.mockResolvedValueOnce({
      genesis: adoptionGenesis(),
      controllerKey: null,
      controllerIndex: 0,
      controllerSeq: 0,
      handovers: [],
      nodes: [parent, { ...child, nodeID: node(7) }],
    })
    await expect(inspectAnchoredCommit({ message, binding, identity, chain })).rejects.toThrow()
    info.mockRejectedValueOnce(new Error('lookup failed'))
    await expect(inspectAnchoredCommit({ message, binding, identity, chain })).rejects.toThrow(
      'lookup failed',
    )
  },
)
