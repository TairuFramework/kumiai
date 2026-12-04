import { equalBytes } from '@sozai/bytes'
import { defaultCredentialTypes, isDefaultCredential, nodeTypes } from 'ts-mls'

import { type ControllerBinding, parseMLSCredentialIdentity } from '../credential.js'
import { LeafBindingError } from '../errors.js'
import type { EngineLeaf, LeafCredentialFacts } from './incoming.js'
import { type NativeState, nativeState } from './native-state.js'
import type { EngineState } from './state.js'
import { type OwnedLeaf, type OwnedTree, ownedLeaf } from './state-access.js'

export function leafAt(tree: NativeState['ratchetTree'], index: number): EngineLeaf | undefined {
  const node = tree[index * 2]
  return node?.nodeType === nodeTypes.leaf ? node.leaf : undefined
}

export function leafFromTree(tree: OwnedTree, index: number): OwnedLeaf | undefined {
  return tree.leaves[index]
}

export function credentialEqual(
  a: Pick<EngineLeaf, 'credential'> | LeafCredentialFacts,
  b: Pick<EngineLeaf, 'credential'> | LeafCredentialFacts,
): boolean {
  if ('identity' in a || 'identity' in b) {
    const left =
      'identity' in a
        ? a.identity
        : isDefaultCredential(a.credential) && a.credential.credentialType === 1
          ? a.credential.identity
          : null
    const right =
      'identity' in b
        ? b.identity
        : isDefaultCredential(b.credential) && b.credential.credentialType === 1
          ? b.credential.identity
          : null
    return left != null && right != null && equalBytes(left, right)
  }
  return (
    isDefaultCredential(a.credential) &&
    isDefaultCredential(b.credential) &&
    a.credential.credentialType === defaultCredentialTypes.basic &&
    b.credential.credentialType === defaultCredentialTypes.basic &&
    equalBytes(a.credential.identity, b.credential.identity)
  )
}

export type ReplaceTreeLeafParams = {
  tree: NativeState['ratchetTree']
  index: number
  leaf: EngineLeaf
}

export function replaceTreeLeaf({ tree, index, leaf }: ReplaceTreeLeafParams): void {
  tree[index * 2] = { nodeType: nodeTypes.leaf, leaf }
}

export function renewalTree(
  state: EngineState,
  binding: ControllerBinding,
): {
  state: EngineState
  original: ReturnType<typeof ownedLeaf>
  own: ReturnType<typeof ownedLeaf>
} {
  const index = nativeState(state).privatePath.leafIndex * 2
  const tree = nativeState(state).ratchetTree.slice()
  const original = tree[index]
  if (original?.nodeType !== nodeTypes.leaf || !('identity' in original.leaf.credential))
    throw new LeafBindingError('identity-change')
  const own = structuredClone(original)
  if (!('identity' in own.leaf.credential)) throw new LeafBindingError('identity-change')
  const parsed = parseMLSCredentialIdentity(own.leaf.credential.identity)
  own.leaf.credential.identity = new TextEncoder().encode(
    JSON.stringify({ v: 1, ...parsed, controller: binding }),
  )
  tree[index] = own
  return {
    state: { ...nativeState(state), ratchetTree: tree } as NativeState,
    original: ownedLeaf(original.leaf),
    own: ownedLeaf(own.leaf),
  }
}

export function basicCredentialIdentity(
  credential: EngineLeaf['credential'],
): Uint8Array | undefined {
  return isDefaultCredential(credential) &&
    credential.credentialType === defaultCredentialTypes.basic
    ? credential.identity
    : undefined
}
