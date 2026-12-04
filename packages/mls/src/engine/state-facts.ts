import { nativeState } from './native-state.js'
import type { EngineState } from './state.js'

export function ownLeafIndex(state: EngineState): number {
  return nativeState(state).privatePath.leafIndex
}

export function ownSenderGeneration(state: EngineState): number {
  return (
    nativeState(state).secretTree.leafNodes[ownLeafIndex(nativeState(state)) * 2]?.application
      .generation ?? 0
  )
}

export function receiveGenerations(state: EngineState): Map<number, number> {
  const generations = new Map<number, number>()
  for (const [node, leaf] of Object.entries(nativeState(state).secretTree.leafNodes)) {
    if (leaf != null) generations.set(Number(node), leaf.application.generation)
  }
  return generations
}

export function receiveUnusedGenerations(state: EngineState): Map<number, Set<number>> {
  const generations = new Map<number, Set<number>>()
  for (const [node, leaf] of Object.entries(nativeState(state).secretTree.leafNodes)) {
    if (leaf != null) {
      generations.set(
        Number(node),
        new Set(Object.keys(leaf.application.unusedGenerations).map(Number)),
      )
    }
  }
  return generations
}

export function canAdvanceSender(state: EngineState): boolean {
  return (
    nativeState(state).groupActiveState.kind === 'active' &&
    Object.keys(nativeState(state).unappliedProposals).length === 0
  )
}
