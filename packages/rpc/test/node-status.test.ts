import {
  deriveChainID,
  deriveNodeID,
  encodeSignedHubStatement,
  hubKeyPairFromSeed,
  signHubStatement,
} from '@kumiai/hub-chain'
import type { ChainNodeStatus, StoredMessage } from '@kumiai/hub-protocol'
import type { HubChainCapability } from '@kumiai/hub-tunnel'
import { toB64U } from '@sozai/codec'
import { expect, test, vi } from 'vitest'

import type { HubGroupIdentity } from '../src/hub-activation.js'
import { createInstalledNodeWatcher, inspectAnchoredCommit } from '../src/node-status.js'
import { adoptionGenesis } from './fixtures/adoption-genesis.js'

test('authenticated status defeats sibling position ordering', async () => {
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
  let installedState: 'live' | 'superseded' = 'live'
  const info = vi.fn(async ({ nodes = [] }: { nodes?: Array<string> }) => ({
    genesis: adoptionGenesis(),
    controllerKey: null,
    controllerIndex: 0,
    controllerSeq: 0,
    handovers: [],
    nodes: nodes.map((nodeID) =>
      nodeID === parent.nodeID
        ? parent
        : nodeID === child.nodeID
          ? child
          : {
              nodeID,
              state: installedState,
              adoptedChild: installedState === 'superseded' ? node(8) : null,
              head: null,
            },
    ),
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
  const message: StoredMessage = {
    sequenceID: '10',
    logPosition: '10',
    senderDID: 'did:key:sender',
    topicID: identity.commitTopicID,
    nodeID: node(2),
    payload: new Uint8Array(),
    binding: { chainID: identity.chainID, kind: 'commit' },
    transition: { rotation: rotation(), handover: null, delegation: null },
  }
  const falseStrands: Array<string> = []
  const falseConfirmations: Array<string> = []
  const controller = new AbortController()
  const watcher = createInstalledNodeWatcher({
    chain: () => chain,
    identity,
    signal: controller.signal,
    onStatus: (status) => {
      if (status.state === 'dead') falseStrands.push(status.nodeID)
    },
    onError: (error) => {
      throw error
    },
  })
  watcher.replace({
    audience: chain.audience,
    chainID: identity.chainID,
    nodeID: node(4),
    epoch: 1,
    root: true,
  })
  await watcher.drained()
  for (const [candidatePosition, installedPosition] of [
    ['10', '20'],
    ['20', '10'],
  ] as const) {
    const result = await inspectAnchoredCommit({
      message: { ...message, sequenceID: candidatePosition, logPosition: candidatePosition },
      identity,
      chain,
    })
    expect(result).toEqual({ parent, child })
    expect(result.parent.adoptedChild).toBe(node(4))
    expect(result.child.state).toBe('dead')
    expect(installedPosition === candidatePosition).toBe(false)
    for (const state of ['live', 'superseded'] as const) {
      installedState = state
      await expect(watcher.check()).resolves.toMatchObject({ nodeID: node(4), state })
    }
    expect(falseStrands).toEqual([])
    expect(falseConfirmations).toEqual([])
  }
  for (const state of ['live', 'superseded', null] as const) {
    child = { ...child, state, adoptedChild: state === 'superseded' ? node(6) : null }
    parent = { ...parent, state: 'live', adoptedChild: null }
    await expect(inspectAnchoredCommit({ message, identity, chain })).resolves.toEqual({
      parent,
      child,
    })
  }
  const malformed = [
    { ...message, topicID: 'other' },
    { ...message, nodeID: node(5) },
    { ...message, nodeID: null },
    { ...message, binding: { chainID: identity.chainID, kind: 'rendezvous' as const } },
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
      inspectAnchoredCommit({ message: candidate, identity, chain }).then((result) => {
        falseConfirmations.push(result.child.nodeID)
        return result
      }),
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
  await expect(inspectAnchoredCommit({ message, identity, chain })).rejects.toThrow()
  info.mockRejectedValueOnce(new Error('lookup failed'))
  await expect(inspectAnchoredCommit({ message, identity, chain })).rejects.toThrow('lookup failed')
  expect(falseStrands).toEqual([])
  expect(falseConfirmations).toEqual([])
  watcher.dispose()
})
