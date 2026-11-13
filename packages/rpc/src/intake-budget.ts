/** Shared accounting for retained ciphertext and, during drainage, unsettled request debt. */
export type IntakeBudget = {
  bytes(): number
  charge(bytes: number): void
  release(bytes: number): void
}

export function createIntakeBudget(): IntakeBudget {
  let held = 0
  return {
    bytes: () => held,
    charge: (bytes) => {
      held += bytes
    },
    release: (bytes) => {
      held -= bytes
    },
  }
}
