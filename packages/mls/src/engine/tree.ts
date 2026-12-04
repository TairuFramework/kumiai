import { defaultCredentialTypes, isDefaultCredential, leafNodeSources, nodeTypes } from 'ts-mls'

import { nativeState } from './native-state.js'
import type { EngineState } from './state.js'

export type TreeLeaf = {
  leafIndex: number
  identity: Uint8Array
  signaturePublicKey: Uint8Array
  lifetime: { notBefore: bigint; notAfter: bigint } | null
}

export type TreeView = {
  leafCount: number
  leaf(index: number): TreeLeaf | null
  leaves(): Iterable<TreeLeaf>
}

type LeafFacts = TreeLeaf & {
  source: 'keyPackage' | 'update' | 'commit'
  encryptionKey: Uint8Array
}

function leafFacts(state: EngineState, leafIndex: number): LeafFacts | null {
  const node = nativeState(state).ratchetTree[leafIndex * 2]
  if (node?.nodeType !== nodeTypes.leaf) return null
  const leaf = node.leaf
  if (
    !isDefaultCredential(leaf.credential) ||
    leaf.credential.credentialType !== defaultCredentialTypes.basic
  )
    throw new Error('Expected basic leaf credential')
  return {
    leafIndex,
    identity: new Uint8Array(leaf.credential.identity),
    signaturePublicKey: new Uint8Array(leaf.signaturePublicKey),
    lifetime: leaf.leafNodeSource === leafNodeSources.key_package ? { ...leaf.lifetime } : null,
    source:
      leaf.leafNodeSource === leafNodeSources.key_package
        ? 'keyPackage'
        : leaf.leafNodeSource === leafNodeSources.update
          ? 'update'
          : 'commit',
    encryptionKey: new Uint8Array(leaf.hpkePublicKey),
  }
}

function copyLeaf(leaf: TreeLeaf): TreeLeaf {
  return {
    leafIndex: leaf.leafIndex,
    identity: new Uint8Array(leaf.identity),
    signaturePublicKey: new Uint8Array(leaf.signaturePublicKey),
    lifetime: leaf.lifetime == null ? null : { ...leaf.lifetime },
  }
}

export function treeView(state: EngineState): TreeView {
  let leafCount = Math.ceil(nativeState(state).ratchetTree.length / 2)
  while (leafCount > 0 && nativeState(state).ratchetTree[(leafCount - 1) * 2] == null) leafCount--
  const leaves = Array.from({ length: leafCount }, (_, index) => {
    const facts = leafFacts(nativeState(state), index)
    return facts == null ? null : copyLeaf(facts)
  })
  return Object.freeze({
    leafCount: leaves.length,
    leaf(index: number): TreeLeaf | null {
      if (!Number.isInteger(index) || index < 0 || index >= leaves.length)
        throw new RangeError('Leaf index out of range')
      const leaf = leaves[index]
      return leaf == null ? null : copyLeaf(leaf)
    },
    *leaves(): Iterable<TreeLeaf> {
      for (const leaf of leaves) if (leaf != null) yield copyLeaf(leaf)
    },
  })
}
