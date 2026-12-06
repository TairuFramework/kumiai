import type { Now } from '@sozai/runtime'

export type RecoveryReport<TReason extends string> = { groupID: string; reason: TReason }
export type CreateRecoverySchedulerParams<TReason extends string> = {
  recover: (report: RecoveryReport<TReason>) => Promise<unknown>
  monotonicNow: Now
  cooldownMs?: number
  onStarted?: (report: RecoveryReport<TReason>) => void
  onError?: (report: RecoveryReport<TReason> & { error: unknown }) => void
}
export type RecoveryScheduler<TReason extends string> = {
  report: (report: RecoveryReport<TReason>) => void
  dispose: () => void
}
export const DEFAULT_RECOVERY_COOLDOWN_MS = 60_000

export function createRecoveryScheduler<TReason extends string>(
  params: CreateRecoverySchedulerParams<TReason>,
): RecoveryScheduler<TReason> {
  const cooldownMs = params.cooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS
  const monotonicNow = params.monotonicNow
  const running = new Set<string>()
  const lastStarted = new Map<string, number>()
  let disposed = false
  return {
    report(report): void {
      const { groupID, reason } = report
      if (disposed || running.has(groupID)) return
      const last = lastStarted.get(groupID)
      if (last != null && monotonicNow() - last < cooldownMs) return
      running.add(groupID)
      lastStarted.set(groupID, monotonicNow())
      params.onStarted?.({ groupID, reason })
      void params
        .recover({ groupID, reason })
        .catch((error: unknown) => {
          params.onError?.({ groupID, reason, error })
        })
        .finally(() => {
          running.delete(groupID)
        })
    },
    dispose(): void {
      disposed = true
    },
  }
}
