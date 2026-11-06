type GroupKey = { groupID: string; incarnation: number }
export type ConformanceSourceWireGate = {
  binding: { key: GroupKey; generation: number }
  assertInvocation(): void
  onRevoked(listener: (error: Error) => void): () => void
}

let generation = 0

/** Explicit host authority for standalone peer and tunnel fixtures. */
export function createMemorySourceWire(
  key: GroupKey = { groupID: crypto.randomUUID(), incarnation: 1 },
): ConformanceSourceWireGate {
  return createMemorySourceWireAuthority(key).gate
}

export function createMemorySourceWireAuthority(key: GroupKey): {
  gate: ConformanceSourceWireGate
  revoke(error: Error): void
} {
  let reason: Error | undefined
  const listeners = new Set<(error: Error) => void>()
  const gate: ConformanceSourceWireGate = Object.freeze({
    binding: Object.freeze({ key: Object.freeze({ ...key }), generation: ++generation }),
    assertInvocation() {
      if (reason !== undefined) throw reason
    },
    onRevoked(listener) {
      if (reason !== undefined) listener(reason)
      else listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
  })
  return {
    gate,
    revoke(error) {
      if (reason !== undefined) return
      reason = error
      for (const listener of [...listeners]) {
        try {
          listener(error)
        } catch {
          /* Notifications cannot interrupt revocation. */
        }
      }
      listeners.clear()
    },
  }
}
