import { getBackoffDelay, onAbort, raceSignal } from '@sozai/async'
import type { Scheduler } from '@sozai/runtime'

import type { DeviceGroupCommits } from './commits.js'
import type {
  CreateDeviceParams,
  DeviceProtocols,
  GroupHealth,
  GroupMoveStep,
} from './device-types.js'
import { DeviceErrors } from './error-registry.js'
import {
  GroupRecordConflictError,
  HubChangingError,
  HubMovePendingError,
  HubUnavailableError,
} from './errors.js'
import type { GroupRuntime, StopGroupRuntimeParams } from './group-runtime.js'
import { closesLog, sameHubChange } from './hub-move-record.js'
import type { HubSwitch, RefusedSends } from './hub-switch.js'
import type { GroupRecord, HubChange } from './records.js'
import type { TaskScope } from './tasks.js'
import { withTimeout } from './timeout.js'

const COMMANDS_LIMIT_MS = 30_000

export type HubMoveTarget = {
  groupID: string
  hubURL: string
  hubStoreID: string
}
export type HubMoveWait = {
  committed(): Promise<void>
  cancel(): void
}
export type HubMover = {
  wake(groupID: string): void
  changed(groupID: string, hubChange: HubChange | null): void
  settled(record: GroupRecord): void
  retry(): void
  drop(groupID: string, error: Error): void
  expect(target: HubMoveTarget): HubMoveWait
  health(record: GroupRecord): GroupHealth['move']
}
export type HubMoverParams<TScope, Protocols extends DeviceProtocols> = {
  device: CreateDeviceParams<TScope, Protocols>
  hubs: HubSwitch<TScope, Protocols>
  work: TaskScope
  scheduler: Scheduler
  control<TValue>(groupID: string, fn: () => Promise<TValue>): Promise<TValue>
  canonical(url: string): string
  commits: Map<string, DeviceGroupCommits>
  runtimes: Map<string, GroupRuntime<Protocols>>
  isBroken(groupID: string, runtime: GroupRuntime<Protocols>): boolean
  update(groupID: string, changes: Partial<GroupRecord>): void
  notify(groupID: string): void
  refresh(record: GroupRecord): void
  stop(params: StopGroupRuntimeParams<Protocols>): Promise<void>
}
type MoveHealth = NonNullable<GroupHealth['move']>
type RetryAlarm = { set(delayMs: number): void; clear(): void; cancel(): void }
type MoveState = {
  owner: AbortController
  attempt?: AbortController
  running: boolean
  again: boolean
  failures: number
  retry: RetryAlarm
  health?: MoveHealth
}
type Waiter = {
  target: HubMoveTarget
  armed: boolean
  result: PromiseWithResolvers<void>
}
type MovingGroup<Protocols extends DeviceProtocols> = {
  record: GroupRecord
  runtime: GroupRuntime<Protocols>
}
type PassParams<Protocols extends DeviceProtocols> = {
  current: MovingGroup<Protocols>
  move: HubChange
  state: MoveState
  signal: AbortSignal
}
type StepParams = { groupID: string; state: MoveState; move: HubChange; step: GroupMoveStep }

const sameTarget = (left: HubChange | null, right: HubChange | null): boolean =>
  left?.hubURL === right?.hubURL &&
  left?.hubStoreID === right?.hubStoreID &&
  left?.serverDID === right?.serverDID

export function createHubMover<TScope, Protocols extends DeviceProtocols>({
  device,
  hubs,
  work,
  scheduler,
  control,
  canonical,
  commits,
  runtimes,
  isBroken,
  update,
  notify,
  refresh,
  stop,
}: HubMoverParams<TScope, Protocols>): HubMover {
  const { storage } = device
  const states = new Map<string, MoveState>()
  const waiters = new Set<Waiter>()
  const matches = ({ target }: Waiter, move: Pick<HubChange, 'hubURL' | 'hubStoreID'> | null) =>
    target.hubURL === move?.hubURL && target.hubStoreID === move.hubStoreID
  const settle = (waiter: Waiter, error?: unknown) => {
    waiters.delete(waiter)
    if (error == null) waiter.result.resolve()
    else waiter.result.reject(error)
  }
  const waiting = (groupID: string) =>
    [...waiters].filter((waiter) => waiter.target.groupID === groupID)
  const replaced = (groupID: string, move: HubChange | null) => {
    for (const waiter of waiting(groupID))
      if (waiter.armed && !matches(waiter, move))
        settle(waiter, new HubChangingError(groupID, { interrupted: true }))
  }
  const resolve = (record: GroupRecord) => {
    const { groupID, hubChange, designatedHubURL, source } = record
    for (const waiter of waiting(groupID)) {
      const { hubURL, hubStoreID } = waiter.target
      if (designatedHubURL === hubURL && source?.hubStoreID === hubStoreID) settle(waiter)
      else if (waiter.armed && !matches(waiter, hubChange))
        settle(waiter, new HubChangingError(groupID, { interrupted: true }))
    }
  }
  const readRecord = async (groupID: string) =>
    (await storage.device(storage.base)).groups.get(groupID)
  const read = (groupID: string): Promise<MovingGroup<Protocols> | null> =>
    control(groupID, async () => {
      const record = await readRecord(groupID)
      if (record != null) {
        refresh(record)
        resolve(record)
      }
      const runtime = runtimes.get(groupID)
      return record?.status !== 'active' || runtime == null ? null : { record, runtime }
    })
  const isCurrent = (latest: GroupRecord | null, { record, runtime }: MovingGroup<Protocols>) =>
    latest?.status === 'active' &&
    latest.membership === record.membership &&
    sameHubChange(latest.hubChange, record.hubChange) &&
    runtimes.get(record.groupID) === runtime
  const enter = ({ groupID, state, move, step }: StepParams) => {
    const error = state.health?.hubURL === move.hubURL ? state.health.error : undefined
    state.health = { hubURL: move.hubURL, step, ...(error == null ? {} : { error }) }
    notify(groupID)
  }
  const rebuild = async (
    { record: { groupID }, runtime }: MovingGroup<Protocols>,
    signal: AbortSignal,
  ) => {
    await raceSignal(commits.get(groupID)?.drained() ?? Promise.resolve(), signal)
    try {
      await stop({
        runtime,
        error: new HubChangingError(groupID, { interrupted: true }),
        refusal: new HubChangingError(groupID),
      })
    } catch (error) {
      device.logger?.warn('Group shutdown failed', { groupID, error })
    }
    await control(groupID, async () => {
      if (runtimes.get(groupID) === runtime) await hubs.restart(groupID)
    })
  }
  const saveRead = (current: MovingGroup<Protocols>): Promise<GroupRecord | null> => {
    const { groupID } = current.record
    return control(groupID, () =>
      storage.withTransaction(storage.base, async (tx) => {
        const { groups } = await storage.device(tx)
        const latest = await groups.get(groupID)
        if (latest?.hubChange == null || !isCurrent(latest, current)) return null
        const hubChange = { ...latest.hubChange, readOwed: false }
        if (!(await groups.replace({ ...latest, hubChange })))
          throw new GroupRecordConflictError(groupID)
        const revision = latest.revision + 1
        storage.onCommit(tx, () => update(groupID, { hubChange, revision }))
        return { ...latest, hubChange, revision }
      }),
    )
  }
  const pass = async ({ current, move, state, signal }: PassParams<Protocols>) => {
    const { groupID } = current.record
    const groupCommits = commits.get(groupID)
    if (groupCommits == null) return
    const closing = closesLog(current.record)
    let { record, runtime } = current
    if (closing) {
      enter({ groupID, state, move, step: 'leaving' })
      if (isBroken(groupID, runtime)) {
        await rebuild(current, signal)
        const rebuilt = await read(groupID)
        if (rebuilt == null || !sameHubChange(rebuilt.record.hubChange, move)) return
        record = rebuilt.record
        runtime = rebuilt.runtime
      }
      await raceSignal(
        runtime.run((peer) => groupCommits.leaveLog({ peer, read: move.readOwed })),
        signal,
      )
      if (move.readOwed) {
        const saved = await saveRead({ record, runtime })
        if (saved == null) return
        record = saved
      }
    }
    enter({ groupID, state, move, step: 'checking' })
    const hubURL = canonical(move.hubURL)
    const { source } = await hubs.checkHub({ groupID, hubURL, expected: move, signal })
    const resume = closing ? undefined : groupCommits.hold(new HubChangingError(groupID))
    let sends: RefusedSends | undefined
    const release = () => {
      sends?.release()
      resume?.()
    }
    try {
      const commandsEnded =
        closing ||
        (await withTimeout({
          work: groupCommits.drained().then(() => true),
          delay: COMMANDS_LIMIT_MS,
          signal,
          error: () =>
            DeviceErrors.create('GROUP_COMMANDS_PENDING', {
              message: 'Group commands are still running',
            }),
        }).catch(() => {
          signal.throwIfAborted()
          return false
        }))
      enter({ groupID, state, move, step: 'switching' })
      const refused = await hubs.refuseSends({
        groupID,
        commits: groupCommits,
        interrupt: {
          error: new HubUnavailableError(record.designatedHubURL ?? hubURL, { interrupted: true }),
          now: !commandsEnded,
        },
        signal,
      })
      sends = refused
      await control(groupID, async () => {
        const latest = await readRecord(groupID)
        if (latest == null || signal.aborted || !isCurrent(latest, { record, runtime })) return
        await hubs.switchGroup({
          runtime,
          reason: refused.reason,
          expected: latest,
          hubURL,
          source,
          release,
        })
      })
    } finally {
      release()
    }
  }
  const run = async (groupID: string, state: MoveState) => {
    const ended = () => state.owner.signal.aborted || work.signal.aborted
    try {
      for (;;) {
        state.again = false
        state.attempt = new AbortController()
        let current: MovingGroup<Protocols> | null = null
        try {
          current = await read(groupID)
          const move = current?.record.hubChange
          if (ended()) return
          const signal = AbortSignal.any([work.signal, state.owner.signal, state.attempt.signal])
          if (current == null || move == null) {
            if (current?.runtime.status().closed === true) await rebuild(current, signal)
            if (state.again) continue
            if (states.get(groupID) === state) states.delete(groupID)
            return
          }
          await pass({ current, move, state, signal })
          state.failures = 0
        } catch (error) {
          if (ended()) return
          if (state.attempt.signal.aborted) continue
          const move = current?.record.hubChange
          if (current != null && move != null) {
            const latest = await read(groupID).catch(() => current)
            if (ended()) return
            if (
              latest?.record.membership !== current.record.membership ||
              !sameTarget(latest.record.hubChange, move)
            )
              continue
            state.health = { step: 'checking', ...state.health, hubURL: move.hubURL, error }
            notify(groupID)
            for (const waiter of waiting(groupID))
              if (matches(waiter, move))
                settle(
                  waiter,
                  new HubMovePendingError({
                    groupID,
                    hubURL: move.hubURL,
                    committed: true,
                    cause: error,
                  }),
                )
          }
          device.logger?.debug('Group move will retry', { groupID, error })
          if (state.again) continue
          state.failures++
          state.retry.set(getBackoffDelay({ initialMs: 1000, maxMs: 60_000 }, state.failures))
          return
        }
      }
    } finally {
      state.running = false
    }
  }
  const mover: HubMover = {
    wake: (groupID) => {
      if (work.signal.aborted) return
      let state = states.get(groupID)
      if (state == null) {
        state = {
          owner: new AbortController(),
          running: false,
          again: false,
          failures: 0,
          retry: scheduler.alarm(() => mover.wake(groupID), {
            name: 'hub move retry',
            keepAlive: true,
          }),
        }
        states.set(groupID, state)
      }
      state.retry.clear()
      if (state.running) {
        state.again = true
        return
      }
      const owned = state
      owned.running = true
      void work
        .run(() => run(groupID, owned))
        .catch((error) => {
          if (!work.signal.aborted) device.logger?.warn('Group move failed', { groupID, error })
        })
    },
    changed: (groupID, hubChange) => {
      replaced(groupID, hubChange)
      const state = states.get(groupID)
      if (state != null) state.failures = 0
      state?.attempt?.abort(new HubChangingError(groupID))
      mover.wake(groupID)
    },
    settled: resolve,
    retry: () => {
      for (const [groupID, state] of states) {
        state.failures = 0
        mover.wake(groupID)
      }
    },
    drop: (groupID, error) => {
      const state = states.get(groupID)
      states.delete(groupID)
      state?.retry.cancel()
      state?.owner.abort(error)
      for (const waiter of waiting(groupID)) settle(waiter, error)
    },
    expect: (target) => {
      const waiter: Waiter = {
        target,
        armed: false,
        result: Promise.withResolvers<void>(),
      }
      waiter.result.promise.catch(() => {})
      waiters.add(waiter)
      return {
        cancel: () => {
          waiters.delete(waiter)
        },
        committed: async () => {
          waiter.armed = true
          const { groupID, hubURL } = target
          if (waiters.has(waiter)) {
            try {
              const record = await control(groupID, () => readRecord(groupID))
              if (record != null) resolve(record)
              else settle(waiter, new HubChangingError(groupID, { interrupted: true }))
            } catch (error) {
              settle(
                waiter,
                new HubMovePendingError({ groupID, hubURL, committed: true, cause: error }),
              )
            }
          }
          await waiter.result.promise
        },
      }
    },
    health: (record) => {
      const move = record.hubChange
      if (move == null) return null
      const known = states.get(record.groupID)?.health
      if (known?.hubURL === move.hubURL) return known
      return { hubURL: move.hubURL, step: closesLog(record) ? 'leaving' : 'checking' }
    },
  }
  onAbort(work.signal, () => {
    for (const state of states.values()) state.retry.cancel()
    states.clear()
    for (const waiter of waiters) settle(waiter, work.signal.reason)
  })
  return mover
}
