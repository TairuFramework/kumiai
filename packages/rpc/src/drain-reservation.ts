import {
  createIntakeBudget,
  type IntakeBudget,
  type IntakeInventory,
  type IntakeInventoryEntry,
  type IntakeRequest,
} from './intake-budget.js'

export type DrainReservation = {
  open(
    inherited: Array<{ limit: number; settled?: Promise<void> }>,
    inventoryBytes: IntakeInventory,
  ): void
  reserve(signal?: AbortSignal): IntakeRequest | null
  retain(occurrence: IntakeInventoryEntry): void
  close(): void
  active(): boolean
}

type ReservedFetch = { budget: IntakeBudget; request: IntakeRequest; claimed: boolean }
const reservedFetches = new WeakMap<AbortSignal, ReservedFetch>()

/** A mux can consume its traversal's ticket only from the same persistence owner's budget. */
export function reservedDrainFetch(
  signal: AbortSignal,
  budget: IntakeBudget,
): IntakeRequest | undefined {
  const reserved = reservedFetches.get(signal)
  if (reserved == null || reserved.budget !== budget || reserved.claimed) return
  return reserved.request
}

export function claimDrainFetch(
  signal: AbortSignal,
  budget: IntakeBudget,
): IntakeRequest | undefined {
  const request = reservedDrainFetch(signal, budget)
  if (request != null) {
    const reserved = reservedFetches.get(signal)
    if (reserved != null) reserved.claimed = true
  }
  return request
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
    retain: (occurrence) => budget.retain(occurrence),
    reserve: (signal) => {
      if (!budget.active(owner)) throw new Error('Drain reservation is not active')
      const request = budget.reserve()
      if (request === null || signal == null) return request
      const reserved = { budget, request, claimed: false }
      reservedFetches.set(signal, reserved)
      return {
        limit: request.limit,
        settled: request.settled,
        observed: (bytes) => {
          if (!reserved.claimed) request.observed(bytes)
        },
        release: (observedBytes) => {
          if (!reserved.claimed) {
            reservedFetches.delete(signal)
            request.release(observedBytes)
          }
        },
      }
    },
    close: () => budget.close(owner),
    active: () => budget.active(owner),
  }
}
