import { normalizeDID } from '@kokuin/token'

import { readCapability } from './capability.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from './credential.js'
import { type LeafFacts, leafFacts, type ProposalFacts } from './engine/incoming.js'
import { leafFromTree as leafAt } from './engine/lifecycle.js'
import type { EngineState } from './engine/state.js'
import type { OwnedTree } from './engine/state-access.js'
import { LeafBindingError } from './errors.js'

/** More than one leaf of a lifecycle group names the DID an admission would replace. */
export class DuplicateMemberLeafError extends Error {
  #did: string

  constructor(did: string) {
    super(`The group holds more than one leaf for ${did}`)
    this.name = 'DuplicateMemberLeafError'
    this.#did = did
  }

  get did(): string {
    return this.#did
  }
}

function leafDID(leaf: LeafFacts): string | undefined {
  if (leaf.identity == null) return undefined
  try {
    const { id } = parseMLSCredentialIdentity(leaf.identity)
    return id === '' ? undefined : normalizeDID(id)
  } catch {
    return undefined
  }
}

export function bindingIssuedAt(binding: ControllerBinding): number {
  if (binding.member != null && binding.iat != null) return binding.iat
  if (binding.capability == null) throw new LeafBindingError('controller-mismatch')
  return readCapability(binding.capability).payload.iat
}

function leafBindingIssuedAt(leaf: LeafFacts): number | undefined {
  if (leaf.identity == null) return undefined
  const binding = parseMLSCredentialIdentity(leaf.identity).controller
  return binding == null ? undefined : bindingIssuedAt(binding)
}

/**
 * A replacement carries a controller grant issued strictly after the replaced leaf's, so a key
 * package published under the leaf's current grant cannot evict that leaf.
 */
export function assertNewerBinding(leaf: LeafFacts, replaced: LeafFacts): void {
  const next = leafBindingIssuedAt(leaf)
  const previous = leafBindingIssuedAt(replaced)
  if (next == null || previous == null || next <= previous)
    throw new LeafBindingError('renewal-order')
}

function leafIndicesOf(tree: EngineState['ratchetTree'] | OwnedTree, did: string): Array<number> {
  const indices: Array<number> = []
  for (const position of Array.from(
    { length: Array.isArray(tree) ? tree.length : tree.leaves.length * 2 },
    (_, index) => index,
  )) {
    const leaf = leafAt(tree, position / 2)
    if (leaf != null && leafDID(leafFacts(leaf)) === did) indices.push(position / 2)
  }
  return indices
}

/**
 * The leaf an admission of `leaf` replaces: the one leaf the tree already holds for the same DID,
 * or `undefined` when it holds none. Two or more such leaves are ambiguous and refused.
 */
export function staleLeafIndex(
  tree: EngineState['ratchetTree'] | OwnedTree,
  leaf: LeafFacts,
): number | undefined {
  const did = leafDID(leaf)
  if (did == null) return undefined
  const indices = leafIndicesOf(tree, did)
  if (indices.length > 1) throw new DuplicateMemberLeafError(did)
  return indices[0]
}

export type StaleLeafReplacementParams = {
  /** The tree before the commit. */
  before: EngineState['ratchetTree'] | OwnedTree
  /** The leaf a Remove targets. */
  target: number
  /** Every proposal the commit carries. */
  proposals: Array<ProposalFacts>
  /** The committer's leaf. */
  committer: number
  /** The deny sets the replaced DID must be absent from. */
  denied: Array<ReadonlySet<string>>
}

/**
 * The added leaf that replaces `target` in the same commit, when the commit is an admission of a
 * fresh key package for the DID whose only leaf `target` is. The caller still judges that leaf as
 * the replacement of `target`; this only finds the pairing.
 */
export function stalePairedAdd(params: StaleLeafReplacementParams): LeafFacts | undefined {
  const { before, target, proposals, committer, denied } = params
  if (target === committer) return undefined
  const leaf = leafAt(before, target)
  if (leaf == null) return undefined
  const did = leafDID(leafFacts(leaf))
  if (did == null || leafIndicesOf(before, did).length !== 1) return undefined
  if (denied.some((set) => [...set].some((held) => normalizeDID(held) === did))) return undefined
  const removes = proposals.filter(
    (proposal) => proposal.kind === 'remove' && proposal.removed === target,
  )
  const adds = proposals.flatMap((proposal) =>
    proposal.kind === 'add' && leafDID(proposal.leaf) === did ? [proposal.leaf] : [],
  )
  return removes.length === 1 && adds.length === 1 ? adds[0] : undefined
}
