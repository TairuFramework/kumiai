import type { GroupKey } from './control/types.js'

export type SourceBinding = { key: GroupKey; generation: number }

export type WireUse = { kind: 'authority' | 'receive' | 'fetch' | 'checkpoint' | 'settlement' }
export type QuiesceLease = {
  readonly key: GroupKey
  readonly transition: string
  readonly owner: object
  release(): void
}

const requestUses = new WeakMap<object, WireUse>()
/** Preserve transport classification when a host defers its actual invocation. */
export function recordWireUse(request: object, use?: WireUse): void {
  if (use !== undefined) requestUses.set(request, use)
}
export function requestWireUse(request: object): WireUse | undefined {
  return requestUses.get(request)
}

/**
 * Captures one admitted incarnation and generation. Hosts that defer transport internally must
 * retain this gate and check it synchronously at their actual invocation boundary.
 */
export type SourceWireGate = {
  binding: SourceBinding
  assertInvocation(use?: WireUse): void
  assertRequest(request: object): void
  onRevoked(listener: (error: Error) => void): () => void
}

/** Shared wire allowlist for source quiesce and suspended control. */
export function quiesceAllowsWire(use?: WireUse): boolean {
  return use !== undefined
}
