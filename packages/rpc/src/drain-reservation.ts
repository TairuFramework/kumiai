import { defer } from '@sozai/async'

import { frameID } from './app-lane.js'
import { type Obligation, type Occurrence, obligationKey } from './drain-obligations.js'
import {
  createIntakeBudget,
  type IntakeBudget,
  type IntakeInventory,
  type IntakeRequest,
} from './intake-budget.js'

export type DrainFetchTicket = IntakeRequest & {
  available(budget: IntakeBudget): boolean
  claim(budget: IntakeBudget): IntakeRequest | undefined
}

export type DrainObligationState = {
  prefixUnknown: boolean
  retain(occurrence: Occurrence): void
  settle(occurrence: Occurrence): void
}

export type DrainReservation = {
  open(
    inherited: Array<{ limit: number; settled?: Promise<void> }>,
    inventoryBytes: IntakeInventory,
  ): void
  reserve(): DrainFetchTicket | null
  state(obligation: Obligation): DrainObligationState
  releaseObligation(obligation: Obligation): void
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
  const states = new Map<string, DrainObligationState & { release(): void }>()
  const occurrenceKey = (occurrence: Occurrence) =>
    JSON.stringify([occurrence.position, frameID(occurrence.topicID, occurrence.bytes)])
  const close = () => {
    for (const state of states.values()) state.release()
    states.clear()
    budget.close(owner)
  }
  return {
    open: (inherited, inventoryBytes) => {
      close()
      budget.open({ ...params, owner, inherited, inventoryBytes })
    },
    state: (obligation) => {
      const key = obligationKey(obligation)
      let state = states.get(key)
      if (state != null) return state
      const settlements = new Map<string, () => void>()
      let released = false
      state = {
        prefixUnknown: false,
        retain: (occurrence) => {
          const id = occurrenceKey(occurrence)
          if (released || settlements.has(id)) return
          const settled = defer<void>()
          settlements.set(id, () => settled.resolve())
          budget.retain(
            {
              topicID: occurrence.topicID,
              logPosition: occurrence.position,
              bytes: occurrence.bytes,
              settled: settled.promise,
            },
            owner,
          )
        },
        settle: (occurrence) => {
          const id = occurrenceKey(occurrence)
          settlements.get(id)?.()
          settlements.delete(id)
        },
        release: () => {
          released = true
          for (const settle of settlements.values()) settle()
          settlements.clear()
        },
      }
      states.set(key, state)
      return state
    },
    releaseObligation: (obligation) => {
      const key = obligationKey(obligation)
      states.get(key)?.release()
      states.delete(key)
    },
    reserve: () => {
      if (!budget.active(owner)) throw new Error('Drain reservation is not active')
      const request = budget.reserve()
      if (request === null) return null
      let claimed = false
      let released = false
      const available = (candidate: IntakeBudget) => candidate === budget && !claimed && !released
      return {
        limit: request.limit,
        settled: request.settled,
        available,
        claim: (candidate) => {
          if (!available(candidate)) return
          claimed = true
          return request
        },
        observed: (bytes) => {
          if (!claimed) request.observed(bytes)
        },
        release: (observedBytes) => {
          if (!claimed) {
            released = true
            request.release(observedBytes)
          }
        },
      }
    },
    close,
    active: () => budget.active(owner),
  }
}
