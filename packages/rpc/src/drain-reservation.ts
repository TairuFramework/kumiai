import { createIntakeBudget, type IntakeBudget, type IntakeInventory } from './intake-budget.js'

export type DrainReservation = {
  open(
    inherited: Array<{ limit: number; settled?: Promise<void> }>,
    inventoryBytes: IntakeInventory,
  ): void
  reserve(): { limit: number; release(observedBytes: number): void } | null
  close(): void
  active(): boolean
}

export function createDrainReservation(params: {
  softBudget: number
  frameBytes: number
  /** The ingress holder's budget. Omit only for an isolated reservation. */
  budget?: IntakeBudget
}): DrainReservation {
  const budget = params.budget ?? createIntakeBudget()
  const owner = {}
  return {
    open: (inherited, inventoryBytes) =>
      budget.open({ ...params, owner, inherited, inventoryBytes }),
    reserve: () => {
      if (!budget.active(owner)) throw new Error('Drain reservation is not active')
      return budget.reserve()
    },
    close: () => budget.close(owner),
    active: () => budget.active(owner),
  }
}
