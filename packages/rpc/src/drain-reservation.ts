import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'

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
  observe(page: HubFetchTopicResult): void
}

export type DrainObligationState = {
  active(): boolean
  prefixUnknown: boolean
  retained(): Array<Occurrence>
  retain(occurrence: Occurrence): void
  settle(occurrence: Occurrence): void
}

export type DrainReservation = {
  open(
    inherited: Array<{ limit: number; settled?: Promise<void> }>,
    inventoryBytes: IntakeInventory,
  ): void
  reserve(
    observe?: (page: HubFetchTopicResult, ticket: IntakeRequest) => void,
  ): DrainFetchTicket | null
  state(obligation: Obligation): DrainObligationState
  releaseObligation(obligation: Obligation): void
  /** Detach this reservation. Obligation bytes and request debt remain owned until settlement. */
  close(): void
  active(): boolean
}

export function createDrainReservation(params: {
  softBudget: number
  frameBytes: number
  /** The ingress holder's budget. Omit only for an isolated reservation. */
  budget?: IntakeBudget
}): DrainReservation {
  // Competing operations share this ledger; obligation keys separate ownership, not byte charges.
  const budget = params.budget ?? createIntakeBudget()
  const owner = {}
  const intakeOccurrence = (occurrence: Occurrence) => ({
    topicID: occurrence.topicID,
    logPosition: occurrence.position,
    bytes: occurrence.bytes,
    epoch: occurrence.epoch,
  })
  return {
    open: (inherited, inventoryBytes) => {
      budget.open({ ...params, owner, inherited, inventoryBytes })
    },
    state: (obligation) => {
      const state = budget.obligationState(obligationKey(obligation))
      return {
        active: state.active,
        get prefixUnknown() {
          return state.prefixUnknown
        },
        set prefixUnknown(value) {
          state.prefixUnknown = value
        },
        retained: () => {
          return state.retained().map((entry) => ({
            topicID: entry.topicID,
            position: entry.logPosition,
            bytes: entry.bytes,
            epoch: entry.epoch,
          }))
        },
        retain: (occurrence) => state.retain(intakeOccurrence(occurrence)),
        settle: (occurrence) => state.settle(intakeOccurrence(occurrence)),
      }
    },
    releaseObligation: (obligation) => {
      budget.releaseObligation(obligationKey(obligation))
    },
    reserve: (observe) => {
      if (!budget.active(owner)) throw new Error('Drain reservation is not active')
      const request = budget.reserve()
      if (request === null) return null
      let claimed = false
      let released = false
      let observed = false
      const available = (candidate: IntakeBudget) => candidate === budget && !claimed && !released
      const ticket: DrainFetchTicket = {
        limit: request.limit,
        settled: request.settled,
        available,
        observe: (page) => {
          if (observed) return
          observed = true
          observe?.(page, ticket)
        },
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
      return ticket
    },
    close: () => budget.close(owner),
    active: () => budget.active(owner),
  }
}
