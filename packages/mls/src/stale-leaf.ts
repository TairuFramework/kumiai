import { normalizeDID } from '@kokuin/token'

import { readCapability } from './capability.js'
import { resolveToken, type TokenLookup } from './capability-tokens.js'
import { type ControllerBinding, parseMLSCredentialIdentity } from './credential.js'
import { type LeafFacts, leafFacts, type ProposalFacts } from './engine/incoming.js'
import { leafFromTree as leafAt } from './engine/lifecycle.js'
import type { OwnedTree } from './engine/state-access.js'
import { LeafBindingError } from './errors.js'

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

export function bindingIssuedAt(binding: ControllerBinding, tokens: TokenLookup): number {
  if (binding.member != null && binding.iat != null) return binding.iat
  if (binding.capabilityDigest == null) throw new LeafBindingError('controller-mismatch')
  return readCapability(resolveToken({ digest: binding.capabilityDigest, lookup: tokens })).payload
    .iat
}

function leafBindingIssuedAt(leaf: LeafFacts, tokens: TokenLookup): number | undefined {
  if (leaf.identity == null) return undefined
  const binding = parseMLSCredentialIdentity(leaf.identity).controller
  return binding == null ? undefined : bindingIssuedAt(binding, tokens)
}

export function assertNewerBinding(
  leaf: LeafFacts,
  replaced: LeafFacts,
  tokens: TokenLookup,
): void {
  const next = leafBindingIssuedAt(leaf, tokens)
  const previous = leafBindingIssuedAt(replaced, tokens)
  if (next == null || previous == null || next <= previous)
    throw new LeafBindingError('renewal-order')
}

function leafIndicesOf(tree: OwnedTree, did: string): Array<number> {
  const indices: Array<number> = []
  for (const position of Array.from({ length: tree.leaves.length * 2 }, (_, index) => index)) {
    const leaf = leafAt(tree, position / 2)
    if (leaf != null && leafDID(leafFacts(leaf)) === did) indices.push(position / 2)
  }
  return indices
}

export function staleLeafIndex(tree: OwnedTree, leaf: LeafFacts): number | undefined {
  const did = leafDID(leaf)
  if (did == null) return undefined
  const indices = leafIndicesOf(tree, did)
  if (indices.length > 1) throw new DuplicateMemberLeafError(did)
  return indices[0]
}

export type StaleLeafReplacementParams = {
  before: OwnedTree
  target: number
  proposals: Array<ProposalFacts>
  committer: number
  denied: Array<ReadonlySet<string>>
}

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
