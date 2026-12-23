import {
  DEFAULT_RECOVERY_COOLDOWN_MS,
  type RecoveryEvent,
  type StrandObservation,
} from '@kumiai/rpc'
import type { Logger } from '@sozai/log'
import type { Runtime } from '@sozai/runtime'

export type RecoveryReason = 'ratchetWindow' | 'stateMismatch' | 'manual'
export type RecoveryState = {
  recovery: 'idle' | 'running' | 'stranded' | 'renewalRequired'
  refused: boolean
  error?: unknown
}
export type DeviceRecovery = {
  report(reason: Exclude<RecoveryReason, 'manual'>): void
  recover(): Promise<{ advanced: boolean }>
  observe(event: RecoveryEvent): void
  strand(event: StrandObservation): void
  caughtUp(): void
  epochChanged(): void
  state(): RecoveryState
  dispose(): void
}
export type DeviceRecoveryParams = {
  groupID: string
  runtime: Runtime
  eligible(): boolean
  epoch?(): number | null
  run(): Promise<{ advanced: boolean }>
  cooldownMs?: number
  onChange(): void
  logger?: Logger
}
export function createDeviceRecovery(params: DeviceRecoveryParams): DeviceRecovery {
  let disposed = false
  let pending = false
  let reports = 0
  let lastStart = Number.NEGATIVE_INFINITY
  let running: Promise<{ advanced: boolean }> | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let renewalEpoch: number | null | undefined
  let state: RecoveryState = { recovery: 'idle', refused: false }
  const completed = new Set<string>()
  const update = (next: RecoveryState) => {
    state = next
    params.onChange()
  }
  const held = () => {
    if (renewalEpoch !== undefined && (params.epoch?.() ?? null) !== renewalEpoch) {
      renewalEpoch = undefined
      update({ recovery: 'stranded', refused: false })
    }
    return state.refused || renewalEpoch !== undefined
  }
  const schedule = () => {
    clearTimeout(timer)
    timer = undefined
    if (disposed || !pending || running != null || held()) return
    timer = setTimeout(
      () => {
        timer = undefined
        if (disposed || !params.eligible()) {
          pending = false
          return
        }
        if (held()) return
        void start().catch((error) =>
          params.logger?.warn('Group recovery failed', { groupID: params.groupID, error }),
        )
      },
      Math.max(
        0,
        lastStart +
          (params.cooldownMs ?? DEFAULT_RECOVERY_COOLDOWN_MS) -
          params.runtime.monotonicNow(),
      ),
    )
  }
  const start = (manual = false): Promise<{ advanced: boolean }> => {
    if (running != null) return running
    if (disposed || !params.eligible())
      return Promise.reject(new Error('Group recovery is unavailable'))
    clearTimeout(timer)
    timer = undefined
    pending = manual && pending
    const atStart = reports
    lastStart = params.runtime.monotonicNow()
    running = Promise.resolve()
      .then(() => {
        if (disposed || !params.eligible()) throw new Error('Group recovery is unavailable')
        return params.run()
      })
      .then((result) => {
        if (result.advanced && reports === atStart) pending = false
        if (!disposed && !held() && state.recovery === 'running')
          update({ recovery: 'idle', refused: false })
        return result
      })
      .finally(() => {
        running = undefined
        if (!disposed && state.recovery === 'running')
          update({ recovery: 'stranded', refused: false })
        schedule()
      })
    update({ recovery: 'running', refused: false })
    return running
  }
  return {
    report: () => {
      if (disposed || !params.eligible()) return
      reports++
      pending = true
      schedule()
    },
    recover: () => {
      renewalEpoch = undefined
      if (!disposed) update({ recovery: state.recovery, refused: false })
      return start(true)
    },
    observe: (event) => {
      if (disposed || event.groupID !== params.groupID) return
      if (event.phase === 'started') {
        if (completed.has(event.attemptID)) return
        lastStart = params.runtime.monotonicNow()
        update({ recovery: 'running', refused: false })
      } else {
        completed.add(event.attemptID)
        if (event.phase === 'failed') {
          if (event.reason === 'renewal-required') renewalEpoch = params.epoch?.() ?? null
          update({
            recovery: event.reason === 'renewal-required' ? 'renewalRequired' : 'stranded',
            refused: event.reason === 'refused',
            error: event.error,
          })
        } else {
          renewalEpoch = undefined
          update({ recovery: 'idle', refused: false })
        }
      }
      schedule()
    },
    strand: (event) => {
      if (disposed || event.groupID !== params.groupID) return
      if (event.confidence === 'claimed') {
        params.logger?.warn('Unconfirmed group strand', { event })
        return
      }
      if (state.recovery !== 'running' && !held()) update({ recovery: 'stranded', refused: false })
    },
    caughtUp: () => {
      if (!disposed && !held() && state.recovery === 'stranded') {
        pending = false
        clearTimeout(timer)
        timer = undefined
        update({ recovery: 'idle', refused: false })
      }
    },
    epochChanged: () => {
      held()
      schedule()
    },
    state: () => ({ ...state }),
    dispose: () => {
      disposed = true
      pending = false
      clearTimeout(timer)
      timer = undefined
      state = { recovery: 'idle', refused: false }
    },
  }
}
