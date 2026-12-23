import type { AdoptionResult } from '@kumiai/rpc'

import type { GroupHealth } from './device-types.js'
import type { RecoveryState } from './recovery.js'

export type GroupHealthFacts = {
  local: boolean
  hub: GroupHealth['hub']
  activation: GroupHealth['activation']
  running: boolean
  settled: boolean
  recovery: RecoveryState
  failed?: unknown
  settlementError?: unknown
}
export function groupHealth(facts: GroupHealthFacts): GroupHealth {
  const blocked: GroupHealth['blocked'] =
    facts.failed != null
      ? { reason: 'failed', error: facts.failed }
      : facts.recovery.refused
        ? { reason: 'recoveryRefused', error: facts.recovery.error }
        : facts.hub === 'unavailable' && !facts.local
          ? { reason: 'hub' }
          : facts.settlementError != null
            ? {
                reason:
                  facts.settlementError instanceof Error &&
                  facts.settlementError.name === 'SettlementHookError'
                    ? 'hook'
                    : 'settlement',
                error: facts.settlementError,
              }
            : !facts.settled && facts.running
              ? { reason: 'settlement' }
              : null
  return {
    hub: facts.local ? 'none' : facts.hub,
    activation:
      facts.activation === 'refused'
        ? 'refused'
        : !facts.running
          ? 'pending'
          : facts.local && facts.settled
            ? 'active'
            : facts.activation,
    recovery: facts.recovery.recovery,
    running: facts.running,
    blocked,
  }
}
export function equalHealth(left: GroupHealth, right: GroupHealth): boolean {
  return (
    left.hub === right.hub &&
    left.activation === right.activation &&
    left.recovery === right.recovery &&
    left.running === right.running &&
    left.blocked?.reason === right.blocked?.reason &&
    left.blocked?.error === right.blocked?.error
  )
}

export type AdoptionActivationParams = {
  result: AdoptionResult
  epoch: number | null
  provedEpoch?: number
}
export function adoptionActivation({
  result,
  epoch,
  provedEpoch,
}: AdoptionActivationParams): GroupHealth['activation'] {
  return result.state === 'ready' && epoch != null && provedEpoch === epoch ? 'active' : 'pending'
}
