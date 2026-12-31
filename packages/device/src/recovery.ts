import {
  DEFAULT_RECOVERY_COOLDOWN_MS,
  type RecoveryEvent,
  type StrandObservation,
} from '@kumiai/rpc'
import { getBackoffDelay } from '@sozai/async'
import { EventEmitter, type EventsSource } from '@sozai/event'
import type { Logger } from '@sozai/log'
import type { Runtime, Scheduler } from '@sozai/runtime'

import { DeviceErrors } from './error-registry.js'

export type RecoveryReason = 'ratchetWindow' | 'stateMismatch' | 'unproven' | 'manual'
export type RecoveryState = {
  recovery: 'idle' | 'running' | 'stranded' | 'renewalRequired'
  refused: boolean
  error?: unknown
}
export type DeviceRecoveryEvents = { changed: undefined; advanced: undefined }
export type DeviceRecovery = {
  events: EventsSource<DeviceRecoveryEvents>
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
  scheduler: Scheduler
  eligible(): boolean
  isLocal?: boolean
  epoch?(): number | null
  run(): Promise<{ advanced: boolean }>
  cooldownMs?: number
  logger?: Logger
}
export function createDeviceRecovery(params: DeviceRecoveryParams): DeviceRecovery {
  const { cooldownMs = DEFAULT_RECOVERY_COOLDOWN_MS } = params
  const events = new EventEmitter<DeviceRecoveryEvents>({ logger: params.logger })
  let disposed = false
  let pending = false
  let unproven = false
  let reports = 0
  let reportEpoch: number | null | undefined
  let failures = 0
  let lastStart = Number.NEGATIVE_INFINITY
  let running: Promise<{ advanced: boolean }> | undefined
  let renewalEpoch: number | null | undefined
  let state: RecoveryState = { recovery: 'idle', refused: false }
  let completed: string | undefined
  const update = (next: RecoveryState) => {
    state = next
    events.fire('changed')
  }
  const isWanted = () => pending || (unproven && params.isLocal !== true)
  const held = () => {
    if (renewalEpoch !== undefined && (params.epoch?.() ?? null) !== renewalEpoch) {
      renewalEpoch = undefined
      update({ recovery: 'stranded', refused: false })
    }
    return state.refused || renewalEpoch !== undefined
  }
  const settled = (atStart: number) => {
    failures = 0
    const epoch = params.epoch?.()
    if (reports === atStart || (epoch != null && reportEpoch !== epoch)) pending = false
  }
  const attempt = params.scheduler.alarm(
    () => {
      if (disposed || !params.eligible()) {
        pending = false
        return
      }
      if (held()) return
      void start().catch((error) =>
        params.logger?.warn('Group recovery failed', { groupID: params.groupID, error }),
      )
    },
    { name: 'group recovery', keepAlive: true },
  )
  const schedule = () => {
    attempt.clear()
    if (disposed || !isWanted() || running != null || held()) return
    const cooldown = getBackoffDelay(
      { initialMs: cooldownMs, maxMs: cooldownMs * 10 },
      failures + 1,
    )
    attempt.set(Math.max(0, lastStart + cooldown - params.runtime.monotonicNow()))
  }
  const start = (manual = false): Promise<{ advanced: boolean }> => {
    if (running != null) return running
    if (disposed || !params.eligible())
      return Promise.reject(
        DeviceErrors.create('RECOVERY_UNAVAILABLE', { message: 'Group recovery is unavailable' }),
      )
    attempt.clear()
    const atStart = reports
    lastStart = params.runtime.monotonicNow()
    running = Promise.resolve()
      .then(() => {
        if (disposed || !params.eligible())
          throw DeviceErrors.create('RECOVERY_UNAVAILABLE', {
            message: 'Group recovery is unavailable',
          })
        return params.run()
      })
      .then((result) => {
        const unresolved =
          unproven ||
          (!result.advanced &&
            (state.recovery === 'stranded' || state.recovery === 'renewalRequired'))
        if (unresolved) {
          if (!manual) failures++
        } else if (result.advanced || !manual) settled(atStart)
        if (!disposed && !held() && state.recovery === 'running')
          update({ recovery: unproven ? 'stranded' : 'idle', refused: false })
        return result
      })
      .catch((error) => {
        if (!manual) failures++
        if (!disposed && state.recovery === 'idle')
          update({ recovery: 'stranded', refused: false, error })
        throw error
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
    events,
    report: (reason) => {
      if (disposed || !params.eligible()) return
      if (reason === 'unproven') {
        unproven = true
        if (state.recovery === 'idle') update({ recovery: 'stranded', refused: false })
        schedule()
        return
      }
      reports++
      pending = true
      reportEpoch = params.epoch?.()
      schedule()
    },
    recover: () => {
      if (disposed || !params.eligible())
        return Promise.reject(
          DeviceErrors.create('RECOVERY_UNAVAILABLE', { message: 'Group recovery is unavailable' }),
        )
      renewalEpoch = undefined
      failures = 0
      update({ recovery: state.recovery, refused: false })
      return start(true)
    },
    observe: (event) => {
      if (disposed || event.groupID !== params.groupID) return
      if (event.phase === 'started') {
        if (completed === event.attemptID) return
        lastStart = params.runtime.monotonicNow()
        update({ recovery: 'running', refused: false })
      } else {
        completed = event.attemptID
        if (event.phase === 'failed') {
          if (event.reason === 'renewal-required') renewalEpoch = params.epoch?.() ?? null
          update({
            recovery: event.reason === 'renewal-required' ? 'renewalRequired' : 'stranded',
            refused: event.reason === 'refused',
            error: event.error,
          })
        } else {
          renewalEpoch = undefined
          if (running == null) settled(-1)
          if (!unproven) update({ recovery: 'idle', refused: false })
          else if (running == null) {
            update({ recovery: 'stranded', refused: false })
            events.fire('advanced')
          }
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
      if (unproven) {
        unproven = false
        schedule()
      }
      if (!disposed && !held() && state.recovery === 'stranded' && !pending)
        update({ recovery: 'idle', refused: false })
    },
    epochChanged: () => {
      held()
      schedule()
    },
    state: () => ({ ...state }),
    dispose: () => {
      disposed = true
      pending = false
      unproven = false
      attempt.cancel()
      state = { recovery: 'idle', refused: false }
    },
  }
}
