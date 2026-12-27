import type { GroupHealth } from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import type { RecoveryState } from './recovery.js'

export type GroupHealthFacts = {
  local: boolean
  hub: GroupHealth['hub']
  activation: GroupHealth['activation']
  running: boolean
  settled: boolean
  recovery: RecoveryState
  move?: GroupHealth['move']
  failed?: unknown
  settlementError?: unknown
  subscriptionError?: unknown
}
export function groupHealth(facts: GroupHealthFacts): GroupHealth {
  const blocked: GroupHealth['blocked'] =
    facts.failed != null
      ? { reason: 'failed', error: facts.failed }
      : facts.recovery.refused
        ? { reason: 'recoveryRefused', error: facts.recovery.error }
        : facts.hub === 'unavailable' && !facts.local
          ? { reason: 'hub' }
          : facts.subscriptionError != null
            ? { reason: 'hub', error: facts.subscriptionError }
            : facts.settlementError != null
              ? {
                  reason: DeviceErrors.isDirect(facts.settlementError, 'SETTLEMENT_HOOK_FAILED')
                    ? 'hook'
                    : 'settlement',
                  error: facts.settlementError,
                }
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
    move: facts.move ?? null,
  }
}
export function equalHealth(left: GroupHealth, right: GroupHealth): boolean {
  return (
    left.hub === right.hub &&
    left.activation === right.activation &&
    left.recovery === right.recovery &&
    left.running === right.running &&
    left.blocked?.reason === right.blocked?.reason &&
    left.blocked?.error === right.blocked?.error &&
    left.move?.hubURL === right.move?.hubURL &&
    left.move?.step === right.move?.step &&
    left.move?.error === right.move?.error
  )
}
