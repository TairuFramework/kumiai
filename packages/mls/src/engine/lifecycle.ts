import { equalBytes } from '@sozai/bytes'
import { defaultCredentialTypes, isDefaultCredential, nodeTypes } from 'ts-mls'

import type { ClientState } from '../codec.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from '../credential.js'
import { LeafBindingError } from '../errors.js'
import type { EngineLeaf } from './incoming.js'

export function leafAt(tree: ClientState['ratchetTree'], index: number): EngineLeaf | undefined {
  const node = tree[index * 2]
  return node?.nodeType === nodeTypes.leaf ? node.leaf : undefined
}

export function credentialEqual(
  a: Pick<EngineLeaf, 'credential'>,
  b: Pick<EngineLeaf, 'credential'>,
): boolean {
  return (
    isDefaultCredential(a.credential) &&
    isDefaultCredential(b.credential) &&
    a.credential.credentialType === defaultCredentialTypes.basic &&
    b.credential.credentialType === defaultCredentialTypes.basic &&
    equalBytes(a.credential.identity, b.credential.identity)
  )
}

export function replaceTreeLeaf(
  tree: ClientState['ratchetTree'],
  index: number,
  leaf: EngineLeaf,
): void {
  tree[index * 2] = { nodeType: nodeTypes.leaf, leaf }
}

export function renewalTree(state: ClientState, binding: ControllerBinding) {
  const index = state.privatePath.leafIndex * 2
  const tree = state.ratchetTree.slice()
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
  return { tree, original, own }
}

export function basicCredentialIdentity(
  credential: EngineLeaf['credential'],
): Uint8Array | undefined {
  return isDefaultCredential(credential) &&
    credential.credentialType === defaultCredentialTypes.basic
    ? credential.identity
    : undefined
}
