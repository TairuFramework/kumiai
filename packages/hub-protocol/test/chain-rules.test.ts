import { describe, expect, test } from 'vitest'

import type { ChainNodeRecord, ChainProofRecord, ChainView, ReadScope } from '../src/index.js'
import {
  classifyFrame,
  InvalidStatementError,
  isFrameVisible,
  isWitness,
  liveTip,
  NodeUnknownError,
  pathController,
  pathHead,
  pathTo,
  planAdoption,
  readScope,
  SupersededError,
} from '../src/index.js'

function getNode(view: ChainView, nodeID: string): ChainNodeRecord {
  const node = view.nodes.get(nodeID)
  if (node === undefined) throw new Error(`Missing fixture node: ${nodeID}`)

  return node
}

function createView(): ChainView {
  const nodes = new Map<string, ChainNodeRecord>()

  for (const [nodeID, parentID, epoch] of [
    ['r', null, 0],
    ['a', 'r', 1],
    ['b', 'r', 1],
    ['a1', 'a', 2],
    ['b1', 'b', 2],
    ['b2', 'b1', 3],
    ['c', 'r', 1],
    ['c1', 'c', 2],
  ] as const) {
    nodes.set(nodeID, {
      chainID: 'chain',
      nodeID,
      parentID,
      epoch,
      key: new Uint8Array(32).fill(epoch + 1),
      committerDID: parentID === null ? null : 'did:key:committer',
      publishID: parentID === null ? null : `publish-${nodeID}`,
      acceptedSeq: parentID === null ? null : `sequence-${nodeID}`,
      rotation: parentID === null ? null : new Uint8Array([1]),
      delegation: null,
      handover: nodeID === 'a' ? new Uint8Array([2]) : null,
      handoverKey: nodeID === 'a' ? new Uint8Array(32).fill(6) : null,
      state: 'live',
      adoptedChild: null,
    })
  }

  return {
    chain: {
      chainID: 'chain',
      genesis: new Uint8Array([3]),
      genesisKey: new Uint8Array(32).fill(3),
      rendezvousKey: new Uint8Array(32).fill(4),
      initialControllerKey: new Uint8Array(32).fill(5),
      rootID: 'r',
      commitTopicID: 'commit',
      rendezvousTopicID: 'rendezvous',
      controllerSeq: 7,
      controllerKey: new Uint8Array(32).fill(7),
      handoverCount: 2,
      version: 1,
    },
    nodes,
    commitHeadByNode: new Map(),
  }
}

describe('pathTo', () => {
  test('returns nodes from the root to the requested node', () => {
    const view = createView()
    expect(pathTo(view, 'a1').map((node) => node.nodeID)).toEqual(['r', 'a', 'a1'])
    expect(pathTo(view, 'r').map((node) => node.nodeID)).toEqual(['r'])
  })

  test.each(['unknown', 'a', 'r'])('rejects a missing link: %s', (missingID) => {
    const view = createView()
    view.nodes.delete(missingID)
    expect(() => pathTo(view, missingID === 'unknown' ? 'unknown' : 'a1')).toThrow(NodeUnknownError)
  })
})

describe('pathHead', () => {
  test('uses the accepted sequence until that node has a commit head', () => {
    const view = createView()
    expect(pathHead(view, 'r')).toBeNull()
    expect(pathHead(view, 'a')).toBe('sequence-a')

    view.commitHeadByNode.set('b', 'sequence-b-head')
    expect(pathHead(view, 'a')).toBe('sequence-a')

    view.commitHeadByNode.set('a', 'sequence-a-head')
    view.commitHeadByNode.set('r', 'sequence-r-head')
    expect(pathHead(view, 'a')).toBe('sequence-a-head')
    expect(pathHead(view, 'r')).toBe('sequence-r-head')
  })

  test('rejects an unknown node', () => {
    expect(() => pathHead(createView(), 'unknown')).toThrow(NodeUnknownError)
  })
})

describe('pathController', () => {
  test('uses only handovers on the requested path', () => {
    const view = createView()
    expect(pathController(view, 'a1')).toEqual({ key: new Uint8Array(32).fill(6), nextIndex: 2 })
    expect(pathController(view, 'b')).toEqual({
      key: view.chain.initialControllerKey,
      nextIndex: 1,
    })
    expect(pathController(view, 'r')).toEqual({
      key: view.chain.initialControllerKey,
      nextIndex: 1,
    })
  })

  test('uses the last handover and counts every handover on the path', () => {
    const view = createView()
    const child = getNode(view, 'a1')
    child.handover = new Uint8Array([4])
    child.handoverKey = new Uint8Array(32).fill(8)
    expect(pathController(view, 'a1')).toEqual({ key: child.handoverKey, nextIndex: 3 })
  })

  test('supports a chain without a controller', () => {
    const view = createView()
    view.chain.initialControllerKey = null
    expect(pathController(view, 'b')).toEqual({ key: null, nextIndex: 1 })
  })

  test('rejects a missing ancestor', () => {
    const view = createView()
    view.nodes.delete('a')
    expect(() => pathController(view, 'a1')).toThrow(NodeUnknownError)
  })
})

describe('planAdoption', () => {
  test('supersedes the parent and kills every sibling subtree without mutating the view', () => {
    const view = createView()
    const before = structuredClone(view)
    const result = planAdoption(view, 'a')
    expect({ ...result, dead: result.dead.toSorted() }).toEqual({
      superseded: 'r',
      dead: ['b', 'b1', 'b2', 'c', 'c1'],
    })
    expect(view).toEqual(before)
  })

  test('leaves ancestors and other branches alone when adopting a deeper child', () => {
    expect(planAdoption(createView(), 'a1')).toEqual({ superseded: 'a', dead: [] })
  })

  test.each(['superseded', 'dead'] as const)('rejects a %s parent', (state) => {
    const view = createView()
    getNode(view, 'r').state = state
    expect(() => planAdoption(view, 'a')).toThrow(SupersededError)
  })

  test.each(['a', 'r'])('rejects a missing child or parent: %s', (missingID) => {
    const view = createView()
    view.nodes.delete(missingID)
    expect(() => planAdoption(view, 'a')).toThrow(NodeUnknownError)
  })
})

describe('isWitness', () => {
  test('excludes the committer even with a proof at the parent', () => {
    const child = getNode(createView(), 'a')
    expect(isWitness({ provenNodes: new Set(['r']), child, did: 'did:key:committer' })).toBe(false)
  })

  test('accepts historical proof at the parent even after proving elsewhere', () => {
    const child = getNode(createView(), 'a')
    expect(isWitness({ provenNodes: new Set(['r', 'b1']), child, did: 'did:key:witness' })).toBe(
      true,
    )
  })

  test('rejects a DID without proof at the parent', () => {
    const child = getNode(createView(), 'a')
    expect(isWitness({ provenNodes: new Set(['a', 'b1']), child, did: 'did:key:witness' })).toBe(
      false,
    )
  })

  test('requires proof at the exact parent of a deeper child', () => {
    const child = getNode(createView(), 'a1')
    expect(isWitness({ provenNodes: new Set(['a']), child, did: 'did:key:witness' })).toBe(true)
    expect(isWitness({ provenNodes: new Set(['r']), child, did: 'did:key:witness' })).toBe(false)
  })

  test('rejects the root, which has no parent to witness', () => {
    const child = getNode(createView(), 'r')
    expect(isWitness({ provenNodes: new Set(['r']), child, did: 'did:key:witness' })).toBe(false)
  })
})

function createReadView(): ChainView {
  const view = createView()
  const b = getNode(view, 'b')
  b.parentID = 'a'
  b.epoch = 2
  getNode(view, 'b1').epoch = 3
  getNode(view, 'b2').epoch = 5
  getNode(view, 'a').acceptedSeq = '00010'
  b.acceptedSeq = '00020'
  getNode(view, 'c').state = 'dead'

  return view
}

function createProof(overrides: Partial<ChainProofRecord> = {}): ChainProofRecord {
  return {
    chainID: 'chain',
    did: 'did:key:reader',
    firstNode: 'r',
    latestNode: 'b',
    rendezvous: false,
    ...overrides,
  }
}

function requireScope(view: ChainView, proof = createProof()): ReadScope {
  const scope = readScope(view, proof)
  if (scope === null) throw new Error('Expected a node read scope')

  return scope
}

describe('readScope', () => {
  test('rejects a child without an accepted sequence on a two-node path', () => {
    const view = createReadView()
    const root = getNode(view, 'r')
    const child = getNode(view, 'a')
    child.acceptedSeq = null
    view.nodes = new Map([
      ['r', root],
      ['a', child],
    ])

    expect(() => readScope(view, createProof({ latestNode: 'a' }))).toThrow(InvalidStatementError)
  })

  test('returns no scope without a latest node', () => {
    expect(
      readScope(createReadView(), createProof({ firstNode: null, latestNode: null })),
    ).toBeNull()
  })

  test('reads a root-only chain without a sequence cutoff', () => {
    const view = createReadView()
    const root = getNode(view, 'r')
    view.nodes = new Map([['r', root]])
    const scope = requireScope(view, createProof({ latestNode: 'r' }))

    expect(scope).toEqual({
      chainID: 'chain',
      node: 'r',
      floorEpoch: 0,
      path: [{ nodeID: 'r', through: null }],
    })
    expect(classifyFrame({ view, scope, frame: { nodeID: 'r', sequenceID: '99999' } })).toBe(
      'write',
    )
    expect(liveTip(view)).toBe('r')
  })

  test('builds root-first cutoffs from the next node accepted sequence', () => {
    const view = createReadView()
    const before = structuredClone(view)

    expect(readScope(view, createProof())).toEqual({
      chainID: 'chain',
      node: 'b',
      floorEpoch: 0,
      path: [
        { nodeID: 'r', through: '00010' },
        { nodeID: 'a', through: '00020' },
        { nodeID: 'b', through: null },
      ],
    })
    expect(view).toEqual(before)
  })

  test.each([null, 'unknown'])('rejects a missing first node: %s', (firstNode) => {
    expect(() => readScope(createReadView(), createProof({ firstNode }))).toThrow(NodeUnknownError)
  })

  test('rejects an unknown latest node', () => {
    expect(() => readScope(createReadView(), createProof({ latestNode: 'unknown' }))).toThrow(
      NodeUnknownError,
    )
  })
})

describe('classifyFrame', () => {
  test.each([
    ['r', '00009', 'write'],
    ['r', '00010', 'write'],
    ['r', '00011', 'drop'],
    ['a', '00020', 'write'],
    ['a', '00021', 'drop'],
    ['b', '99999', 'write'],
    ['c', '00001', 'drop'],
  ] as const)('classifies %s at %s as %s', (nodeID, sequenceID, expected) => {
    const view = createReadView()
    const scope = requireScope(view)
    const params = { view, scope, frame: { nodeID, sequenceID } }

    expect(classifyFrame(params)).toBe(expected)
    expect(isFrameVisible(params)).toBe(expected === 'write')
  })

  test('holds descendants of the latest proven node', () => {
    const view = createReadView()
    const scope = requireScope(view, createProof({ latestNode: 'a' }))
    const params = { view, scope, frame: { nodeID: 'b', sequenceID: '00030' } }

    expect(classifyFrame(params)).toBe('hold')
    expect(isFrameVisible(params)).toBe(false)
  })

  test('drops ancestors below the first proven epoch', () => {
    const view = createReadView()
    const scope = requireScope(view, createProof({ firstNode: 'a' }))

    expect(scope.path).toEqual([
      { nodeID: 'a', through: '00020' },
      { nodeID: 'b', through: null },
    ])
    expect(classifyFrame({ view, scope, frame: { nodeID: 'r', sequenceID: '00001' } })).toBe('drop')
  })

  test('uses the floor epoch when the first proven node is on a dead branch', () => {
    const view = createReadView()
    getNode(view, 'a').state = 'superseded'
    const scope = requireScope(view, createProof({ firstNode: 'c' }))

    expect(scope.floorEpoch).toBe(1)
    expect(scope.path).toEqual([
      { nodeID: 'a', through: '00020' },
      { nodeID: 'b', through: null },
    ])
    expect(classifyFrame({ view, scope, frame: { nodeID: 'a', sequenceID: '00015' } })).toBe(
      'write',
    )
    expect(classifyFrame({ view, scope, frame: { nodeID: 'b', sequenceID: '00030' } })).toBe(
      'write',
    )
  })

  test('drops pre-floor descendants after the latest proof moves to an older epoch', () => {
    const view = createReadView()
    const scope = requireScope(view, createProof({ firstNode: 'b2', latestNode: 'b' }))

    expect(scope.floorEpoch).toBe(5)
    expect(scope.path).toEqual([])
    expect(classifyFrame({ view, scope, frame: { nodeID: 'b1', sequenceID: '00030' } })).toBe(
      'drop',
    )
    expect(classifyFrame({ view, scope, frame: { nodeID: 'b2', sequenceID: '00040' } })).toBe(
      'hold',
    )
  })

  test('restores later ancestor frames when the latest proof moves back', () => {
    const view = createReadView()
    const frame = { nodeID: 'a', sequenceID: '00021' }
    const before = requireScope(view)
    const after = requireScope(view, createProof({ latestNode: 'a' }))

    expect(classifyFrame({ view, scope: before, frame })).toBe('drop')
    expect(classifyFrame({ view, scope: after, frame })).toBe('write')
  })

  test('rejects unknown tags even when the scope path is empty', () => {
    const view = createReadView()
    const scope = requireScope(view, createProof({ firstNode: 'b2', latestNode: 'b' }))
    const params = { view, scope, frame: { nodeID: 'unknown', sequenceID: '00001' } }

    expect(() => classifyFrame(params)).toThrow(NodeUnknownError)
    expect(() => isFrameVisible(params)).toThrow(NodeUnknownError)
  })
})

describe('liveTip', () => {
  test('follows adopted children rather than the deepest node', () => {
    const view = createReadView()
    getNode(view, 'r').adoptedChild = 'a'
    getNode(view, 'a').adoptedChild = 'b'

    expect(liveTip(view)).toBe('b')
  })

  test.each(['r', 'b'])('rejects a missing node on the adopted path: %s', (nodeID) => {
    const view = createReadView()
    getNode(view, 'r').adoptedChild = 'b'
    view.nodes.delete(nodeID)

    expect(() => liveTip(view)).toThrow(NodeUnknownError)
  })
})
