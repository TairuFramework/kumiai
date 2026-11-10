import { readMessageEpoch } from '@kumiai/mls'

import type { GroupEpochRuntime } from './registry/types.js'

/** Unauthenticated epoch inspection for a buffered hub view. MLS still decides admission. */
export function createBufferedEpochInspection(runtime: GroupEpochRuntime): {
  inspectEpoch(ciphertext: Uint8Array): bigint | undefined
  currentEpoch(): number | null
  onEpochChanged(listener: () => void): () => void
} {
  return {
    inspectEpoch(ciphertext) {
      try {
        return readMessageEpoch(ciphertext)
      } catch {
        return undefined
      }
    },
    currentEpoch: () => runtime.snapshot()?.epoch ?? null,
    onEpochChanged: (listener) => runtime.onEpochChanged(() => listener()),
  }
}
