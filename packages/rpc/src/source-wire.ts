import type { GroupKey } from './control/types.js'

export type SourceBinding = { key: GroupKey; generation: number }

/**
 * Captures one admitted incarnation and generation. Hosts that defer transport internally must
 * retain this gate and check it synchronously at their actual invocation boundary.
 */
export type SourceWireGate = {
  binding: SourceBinding
  assertInvocation(): void
  onRevoked(listener: (error: Error) => void): () => void
}
