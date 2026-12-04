import type { ClientState } from '../codec.js'

export function ownLeafIndex(state: ClientState): number {
  return state.privatePath.leafIndex
}

export function ownSenderGeneration(state: ClientState): number {
  return state.secretTree.leafNodes[ownLeafIndex(state) * 2]?.application.generation ?? 0
}

export function receiveGenerations(state: ClientState): Map<number, number> {
  const generations = new Map<number, number>()
  for (const [node, leaf] of Object.entries(state.secretTree.leafNodes)) {
    if (leaf != null) generations.set(Number(node), leaf.application.generation)
  }
  return generations
}

export function receiveUnusedGenerations(state: ClientState): Map<number, Set<number>> {
  const generations = new Map<number, Set<number>>()
  for (const [node, leaf] of Object.entries(state.secretTree.leafNodes)) {
    if (leaf != null) {
      generations.set(
        Number(node),
        new Set(Object.keys(leaf.application.unusedGenerations).map(Number)),
      )
    }
  }
  return generations
}

export function canAdvanceSender(state: ClientState): boolean {
  return (
    state.groupActiveState.kind === 'active' && Object.keys(state.unappliedProposals).length === 0
  )
}
