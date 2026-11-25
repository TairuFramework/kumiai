import { defer, onAbort } from '@sozai/async'

import type { GroupKey } from './control/types.js'
import type { PendingAppFrame } from './crypto.js'
import type {
  DeliveryRecordStatus,
  DeliveryScope,
  FinishDebt,
  ProtocolSnapshot,
  RecordDeliveryOwner,
} from './record-delivery-owner.js'

/** An admitted source stopped itself after its transactional effects rolled back. */
export class DeliveryAttemptStopped extends Error {
  #key: Readonly<GroupKey>
  #ids: ReadonlyArray<string>
  #generation: number

  constructor(scope: { key: GroupKey; ids: ReadonlyArray<string>; generation: number }) {
    super('Delivery source stopped during completion')
    this.name = 'DeliveryAttemptStopped'
    this.#key = Object.freeze({ ...scope.key })
    this.#ids = Object.freeze([...scope.ids])
    this.#generation = scope.generation
  }

  get key(): Readonly<GroupKey> {
    return this.#key
  }
  get ids(): ReadonlyArray<string> {
    return this.#ids
  }
  get generation(): number {
    return this.#generation
  }

  names(
    frame: Pick<PendingAppFrame['frame'], 'id' | 'groupID' | 'incarnation'>,
    generation: number,
  ): boolean {
    return (
      this.#key.groupID === frame.groupID &&
      this.#key.incarnation === frame.incarnation &&
      this.#ids.includes(frame.id) &&
      this.#generation === generation
    )
  }
}

export type FinishRevision = Readonly<{ generation: number; version: number }>
export type FinishChanges = {
  current(): FinishRevision
  wait(after: FinishRevision, signal: AbortSignal): Promise<FinishRevision>
  changed(): void
  close(error: unknown): void
}
export type FinishResult =
  | { kind: 'settled' }
  | {
      kind: 'deferred'
      topicID: string
      after: string | null
      target: string
      reason: 'prefix-unproven'
      revision: FinishRevision
    }
/** A bounded optimistic read lost its version fence; retry without publishing provider failure. */
export class DeliverySnapshotPending extends Error {
  constructor() {
    super('Delivery snapshot moved repeatedly')
    this.name = 'DeliverySnapshotPending'
  }
}
/** Hosts must run testDeliveryAdapterConformance from @kumiai/rpc-conformance.
 * Hosts without pending storage must pass testEmptyDeliveryConformance.
 */
export type DeliveryAdapter = {
  /** Withdrawing a local projection stops new turns; an admitted claim finishes its turn. */
  isActive?(): boolean
  snapshot(protocol: string, known: ReadonlyArray<string>, read: number): Promise<ProtocolSnapshot>
  /** Serialize asynchronous work per protocol, including empty turns. */
  claim<T>(protocol: string, work: () => Promise<T>): Promise<T>
  deliver(record: PendingAppFrame): Promise<void>
  /** Settlement proves pending-row removal and completion of the retained finishing debt. */
  finish(debt: FinishDebt): Promise<FinishResult>
  finishRevision(): FinishRevision
  waitForFinishChange(after: FinishRevision, signal: AbortSignal): Promise<FinishRevision>
  waitingDelay?(protocol: string): number | undefined
  dispatchRetry?(protocol: string, selectedID?: string): { initialMs: number; maxMs: number }
  readonly failureSignal?: AbortSignal
}
export type DeliveryCandidate = Readonly<{ id: string; eligible: () => boolean }>
/** Hosts must run testDeliveryExecutorConformance from @kumiai/rpc-conformance. */
export type DeliveryExecutor = {
  readonly generation: number
  request(protocol: string, candidates: () => ReadonlyArray<DeliveryCandidate>): void
  retryNow(protocol?: string): void
  /** Joins one requested protocol turn, excluding subsequent retry delays. */
  joinTurn(protocol: string): Promise<void>
  stopAdmission(): void
  terminalDrain(): DeliveryScope
  admitted(): DeliveryScope
  joinOwnership(scope: DeliveryScope): Promise<void>
  transfer(scope: DeliveryScope, detachProjection: () => Promise<void>): Promise<void>
}

export function createFinishChanges(generation: number): FinishChanges {
  let revision: FinishRevision = Object.freeze({ generation, version: 0 })
  let terminal: { error: unknown } | null = null
  const waiters = new Set<() => void>()
  return {
    current: () => revision,
    wait(after, signal) {
      return new Promise((resolve, reject) => {
        let unsubscribe = () => {}
        const cleanup = () => {
          waiters.delete(check)
          unsubscribe()
        }
        const check = () => {
          if (terminal !== null || signal.aborted || after.generation !== generation) {
            cleanup()
            reject(
              terminal !== null
                ? terminal.error
                : signal.aborted
                  ? signal.reason
                  : new Error('Finish generation mismatch'),
            )
          } else if (after.version !== revision.version) {
            cleanup()
            resolve(revision)
          }
        }
        // Install before rechecking: publication during registration cannot be lost.
        waiters.add(check)
        unsubscribe = onAbort(signal, check)
        check()
      })
    },
    changed() {
      if (terminal !== null) return
      revision = Object.freeze({ generation, version: revision.version + 1 })
      for (const check of [...waiters]) check()
    },
    close(error) {
      if (terminal !== null) return
      terminal = { error }
      for (const check of [...waiters]) check()
    },
  }
}

/** Remaining delays, in milliseconds; null means that kind of work is absent. */
export type NextTurnState = Readonly<{
  dispatchBackoff: number | null
  discoveryBackoff: number | null
  finishBackoff: number | null
  waitingPoll: number | null
  /** Proven finishing work that has not had a turn since its latest transition. */
  finishingDebt: boolean
  requested: boolean
  expedite: boolean
}>

/** A wake requests reconsideration; only a dispatch failure may be expedited. */
export function nextTurnDelay(state: NextTurnState): number | 'park' {
  if (state.finishBackoff !== null) return state.finishBackoff
  if (state.finishingDebt) return 0
  if (state.discoveryBackoff !== null) return state.discoveryBackoff
  if (state.dispatchBackoff !== null) return state.expedite ? 0 : state.dispatchBackoff
  if (state.requested) return 0
  return state.waitingPoll ?? 'park'
}

const idleTurn: NextTurnState = {
  dispatchBackoff: null,
  discoveryBackoff: null,
  finishBackoff: null,
  waitingPoll: null,
  finishingDebt: false,
  requested: false,
  expedite: false,
}

type TurnSchedule = {
  dispatchUntil?: number | null
  discoveryUntil?: number | null
  finishUntil?: number | null
  waitingUntil?: number | null
  finishingDebt?: () => boolean
  refresh?: (schedule: TurnSchedule) => void
}

type ProtocolTask = {
  candidates(): ReadonlyArray<DeliveryCandidate>
  promise: Promise<void> | null
  rerun: boolean
  expedite: boolean
  wake: (() => void) | null
  admitted: Set<string>
  protected: Set<Promise<unknown>>
  turnWaiters: Set<() => void>
}

export function createDeliveryExecutor(params: {
  owner: RecordDeliveryOwner
  adapter: DeliveryAdapter
  now: () => number
  retry: {
    dispatchInitialMs: number
    dispatchMaxMs: number
    finishInitialMs: number
    finishMaxMs: number
  }
}): DeliveryExecutor {
  const { owner, adapter, now, retry } = params
  const generation = adapter.finishRevision().generation
  const lifetime = new AbortController()
  const admission = new AbortController()
  const waits = admission.signal
  onAbort(lifetime.signal, () => admission.abort(lifetime.signal.reason))
  const tasks = new Map<string, ProtocolTask>()
  const scopes = new WeakMap<DeliveryScope, Array<ProtocolTask>>()
  const observations = new Set<{
    scope: DeliveryScope
    roots: Set<ProtocolTask>
    closed: boolean
  }>()
  const stop = () => {
    owner.fail(adapter.failureSignal?.reason)
    lifetime.abort(adapter.failureSignal?.reason)
  }
  onAbort(adapter.failureSignal, stop)
  // An unsealed empty scope observes only terminal failure, never record health.
  const terminal = owner.scope([], [])
  void owner.join(terminal).catch((error: unknown) => lifetime.abort(error))

  function alive(): boolean {
    if (owner.isFailed() && !lifetime.signal.aborted) lifetime.abort()
    return !lifetime.signal.aborted
  }
  function open(): boolean {
    return !admission.signal.aborted && alive()
  }
  function active(protocol: string): Array<DeliveryRecordStatus> {
    return owner.activeIDs(protocol, 'finishing').flatMap((id) => {
      const status = owner.status(id)
      return status === undefined ? [] : [status]
    })
  }
  function debt(record: PendingAppFrame): FinishDebt {
    return {
      key: { groupID: record.frame.groupID, incarnation: record.frame.incarnation },
      id: record.frame.id,
      topicID: record.frame.topicID,
      record,
      coverage: [],
      sourceGeneration: null,
    }
  }
  async function reconcile(protocol: string, completedID?: string): Promise<void> {
    const read = owner.version()
    const known = owner.activeIDs(protocol)
    const snapshot = await adapter.snapshot(protocol, known, read)
    const latestRead = owner.discoveryRead(protocol)
    for (const absent of snapshot.absent) {
      const entry = owner.status(absent.id)
      if (entry?.protocol !== protocol || entry.lifecycle.kind === 'settled') continue
      // Snapshot-derived proofs retain the owner's per-record and per-protocol read fences.
      if (snapshot.read < latestRead || (entry && entry.revision > snapshot.read)) continue
      const record = owner.record(entry.id)
      if (!record) continue
      const key = { groupID: record.frame.groupID, incarnation: record.frame.incarnation }
      if (absent.outcome === 'delivered' || absent.id === completedID) {
        owner.completionCommitted({ key, ids: [entry.id], writeVersion: snapshot.writeVersion }, [
          debt(record),
        ])
      } else {
        owner.removeCommitted({
          key,
          ids: [entry.id],
          writeVersion: snapshot.writeVersion,
          reason: 'removed',
        })
      }
    }
    owner.reconcile(snapshot)
  }
  function admit(task: ProtocolTask, id: string): void {
    task.admitted.add(id)
    for (const observation of observations) {
      if (observation.roots.has(task)) owner.include(observation.scope, [id])
    }
  }
  function unadmit(task: ProtocolTask, id: string): void {
    if (!task.admitted.delete(id) || owner.status(id)?.lifecycle.kind === 'settled') return
    // Existing callers keep their scope; later polls must exclude this dormant ID.
    // Keep extending the old scope until its roots exit, as for any held observation.
    for (const observation of observations) {
      if (observation.roots.has(task)) observation.closed = true
    }
  }
  function protect<T>(task: ProtocolTask, work: () => Promise<T>): Promise<T> {
    const root = work()
    task.protected.add(root)
    void root.then(
      () => task.protected.delete(root),
      () => task.protected.delete(root),
    )
    return root
  }
  async function pause(task: ProtocolTask, delay: number): Promise<void> {
    if (!open()) return
    const ready = defer<void>()
    const wake = () => ready.resolve()
    task.wake = wake
    const timer = setTimeout(wake, Math.max(0, delay))
    const unsubscribe = onAbort(waits, wake)
    try {
      await ready.promise
    } finally {
      clearTimeout(timer)
      unsubscribe()
      if (task.wake === wake) task.wake = null
    }
  }
  async function waitForTurn(task: ProtocolTask, schedule: TurnSchedule): Promise<boolean> {
    const remaining = (until: number | null | undefined) =>
      until == null ? null : Math.max(0, until - now())
    while (open()) {
      schedule.refresh?.(schedule)
      const delay = nextTurnDelay({
        dispatchBackoff: remaining(schedule.dispatchUntil),
        discoveryBackoff: remaining(schedule.discoveryUntil),
        finishBackoff: remaining(schedule.finishUntil),
        waitingPoll: remaining(schedule.waitingUntil),
        finishingDebt: schedule.finishingDebt?.() ?? false,
        requested: task.rerun,
        expedite: task.expedite,
      })
      if (delay === 'park') return false
      if (delay === 0) return true
      // A notification or timer only wakes the planner. Recheck the same deadlines:
      // retryNow alone cannot spend a discovery/finish backoff early.
      await pause(task, delay)
    }
    return false
  }
  async function finish(
    entry: DeliveryRecordStatus,
    task: ProtocolTask,
    started = false,
  ): Promise<void> {
    let delay = retry.finishInitialMs
    let continuing = started
    while (open() || (continuing && alive())) {
      continuing = false
      const token = owner.beginFinish(entry.id)
      if (token === null) {
        const current = owner.status(entry.id)?.lifecycle
        if (!owner.isFailed() && current?.kind === 'active' && current.phase === 'finishing')
          owner.fail(new Error('Finishing admission is already owned within the protocol claim'))
        return
      }
      admit(task, entry.id)
      const finishDebt = owner.finishDebt(entry.id)
      if (finishDebt === null) return
      try {
        let result = await protect(task, () => adapter.finish(finishDebt))
        while (result.kind === 'deferred' && open()) {
          await adapter.waitForFinishChange(result.revision, waits)
          if (!open()) {
            owner.finishStopped(token)
            return
          }
          result = await protect(task, () => adapter.finish(finishDebt))
        }
        if (result.kind === 'settled') {
          owner.finishSucceeded(token)
          if (owner.status(entry.id)?.lifecycle.kind === 'settled') unadmit(task, entry.id)
        } else owner.finishStopped(token)
        return
      } catch (error) {
        if (!alive() || (admission.signal.aborted && error === admission.signal.reason)) {
          owner.finishStopped(token)
          return
        }
        owner.finishFailed(token, error, now() + delay)
        await waitForTurn(task, { finishUntil: now() + delay })
        delay = Math.min(retry.finishMaxMs, delay * 2)
      }
    }
  }
  async function run(protocol: string, task: ProtocolTask): Promise<void> {
    let policy = adapter.dispatchRetry?.(protocol) ?? {
      initialMs: retry.dispatchInitialMs,
      maxMs: retry.dispatchMaxMs,
    }
    let dispatchDelay = policy.initialMs
    let discoveryDelay = policy.initialMs
    let retryID: string | undefined
    function refreshPolicy(schedule?: TurnSchedule): void {
      const next = adapter.dispatchRetry?.(protocol, retryID)
      if (!next || (next.initialMs === policy.initialMs && next.maxMs === policy.maxMs)) return
      policy = next
      dispatchDelay = next.initialMs
      discoveryDelay = next.initialMs
      // Live-to-stored handoff changes the retry policy even while a timer is armed.
      // Refresh its deadline once, preserving a real backoff under the new policy.
      if (schedule?.discoveryUntil != null)
        schedule.discoveryUntil = Math.min(schedule.discoveryUntil, now() + next.initialMs)
      if (schedule?.dispatchUntil != null)
        schedule.dispatchUntil = Math.min(schedule.dispatchUntil, now() + next.initialMs)
    }
    while (open()) {
      task.rerun = false
      if (adapter.isActive?.() === false) return
      if (retryID !== undefined && owner.status(retryID)?.lifecycle.kind !== 'active')
        retryID = undefined
      refreshPolicy()
      let dispatchUntil: number | null = null
      let discoveryUntil: number | null = null
      let read = owner.version()
      try {
        await adapter.claim(protocol, async () => {
          let expeditedReadmission = false
          if (!open()) return
          read = owner.version()
          await reconcile(protocol)
          discoveryDelay = policy.initialMs
          if (!open()) return
          let freshVersion = owner.version()
          // Finishing debt precedes candidate selection, even after its row vanished.
          for (const entry of active(protocol)) {
            if (entry.lifecycle.kind === 'active' && entry.lifecycle.phase === 'finishing') {
              await finish(entry, task)
              freshVersion = -1
            }
          }
          const candidates = task.candidates()
          for (let selected = 0; selected < candidates.length; selected++) {
            const candidate = candidates[selected]
            if (!candidate) continue
            if (!open()) return
            for (;;) {
              if (!open()) return
              if (freshVersion !== owner.version()) {
                read = owner.version()
                await reconcile(protocol)
                freshVersion = owner.version()
              }
              // This protocol claim owns finishing until settlement or terminal failure.
              let finished = false
              for (const unfinished of active(protocol)) {
                if (
                  unfinished.lifecycle.kind === 'active' &&
                  unfinished.lifecycle.phase === 'finishing'
                ) {
                  await finish(unfinished, task)
                  freshVersion = -1
                  finished = true
                }
              }
              if (!finished) break
            }
            if (!open()) return
            const entry = owner.status(candidate.id)
            if (entry?.protocol !== protocol) continue
            const work = entry.lifecycle
            if (work.kind !== 'active') continue
            const admissionDelay = nextTurnDelay({
              ...idleTurn,
              dispatchBackoff:
                work.nextRetryAt === null ? null : Math.max(0, work.nextRetryAt - now()),
              requested: true,
              expedite: task.expedite,
            })
            if (admissionDelay !== 'park' && admissionDelay > 0) {
              dispatchUntil = work.nextRetryAt
              return
            }
            // Must remain synchronous after the awaited claim/read boundaries.
            task.expedite = false
            const token = owner.beginDispatch(entry.id, candidate.eligible)
            if (token === null) continue
            admit(task, entry.id)
            const record = owner.record(entry.id)
            if (!record) return
            let failure: { error: unknown } | null = null
            try {
              await protect(task, () => adapter.deliver(record))
            } catch (error) {
              if (
                error instanceof DeliveryAttemptStopped &&
                error.names(record.frame, generation) &&
                !candidate.eligible()
              ) {
                owner.attemptStopped(token)
                unadmit(task, entry.id)
                return
              }
              failure = { error }
            }
            if (!alive()) return
            // Resolve committed completion before classifying a handler rejection.
            while (alive()) {
              try {
                read = owner.version()
                await reconcile(protocol, failure === null ? entry.id : undefined)
                freshVersion = owner.version()
                discoveryDelay = policy.initialMs
                break
              } catch (error) {
                if (!(error instanceof DeliverySnapshotPending))
                  owner.discoveryFailed(protocol, read, error)
                if (!open()) return
                await waitForTurn(task, {
                  discoveryUntil: now() + discoveryDelay,
                  refresh: refreshPolicy,
                })
                discoveryDelay = Math.min(policy.maxMs, discoveryDelay * 2)
              }
            }
            if (!alive()) return
            const current = owner.status(entry.id)
            if (!current || current.lifecycle.kind === 'settled') {
              unadmit(task, entry.id)
              dispatchDelay = policy.initialMs
              task.rerun = true
              return
            }
            if (current.lifecycle.kind === 'active' && current.lifecycle.phase === 'finishing') {
              if (failure !== null)
                owner.attemptFailed(token, failure.error, now() + retry.finishInitialMs)
              await finish(current, task, true)
              freshVersion = -1
              dispatchDelay = policy.initialMs
              task.rerun = true
              return
            }
            retryID = entry.id
            refreshPolicy()
            const error = failure?.error ?? new Error('Delivery completion remains pending')
            owner.attemptFailed(
              token,
              failure === null ? error : failure.error,
              now() + dispatchDelay,
            )
            const readmissionDelay = nextTurnDelay({
              ...idleTurn,
              dispatchBackoff: dispatchDelay,
              expedite: task.expedite,
            })
            if (readmissionDelay === 0 && !expeditedReadmission) {
              expeditedReadmission = true
              // A dispatcher replacement requested during this attempt gets one immediate
              // admission under the same claim, with a fresh token and eligibility check.
              freshVersion = owner.version()
              selected--
              continue
            }
            // Retain a new request for the next claim; releasing this claim provides fairness.
            dispatchUntil = now() + dispatchDelay
            dispatchDelay = Math.min(policy.maxMs, dispatchDelay * 2)
            return
          }
        })
      } catch (error) {
        if (!open()) return
        if (!(error instanceof DeliverySnapshotPending))
          owner.discoveryFailed(protocol, read, error)
        discoveryUntil = now() + discoveryDelay
        discoveryDelay = Math.min(policy.maxMs, discoveryDelay * 2)
      }
      for (const resolve of task.turnWaiters) resolve()
      task.turnWaiters.clear()
      if (!open()) return
      // A failed turn already has its retry obligation; only a successful turn
      // asks the adapter whether undispatched records need a handler poll.
      const waitingPoll =
        dispatchUntil === null && discoveryUntil === null
          ? adapter.waitingDelay?.(protocol)
          : undefined
      if (
        !(await waitForTurn(task, {
          dispatchUntil,
          discoveryUntil,
          refresh: refreshPolicy,
          waitingUntil: waitingPoll === undefined ? null : now() + waitingPoll,
          // A canonical completion can arrive while discovery is backing off.
          // Admit its new debt immediately, but after a failed read that same debt
          // must respect discovery backoff rather than becoming an urgent spin.
          finishingDebt: () =>
            active(protocol).some((entry) => discoveryUntil === null || entry.revision > read),
        }))
      )
        return
    }
  }
  function start(protocol: string, task: ProtocolTask): void {
    // No turn exists until a caller requests work; run() owns its scheduling policy.
    if (task.promise !== null || !open() || !task.rerun) return
    task.promise = Promise.resolve()
      .then(() => run(protocol, task))
      .catch((error: unknown) => owner.fail(error))
      .finally(() => {
        task.promise = null
        for (const id of task.admitted) {
          if (owner.status(id)?.lifecycle.kind !== 'active') unadmit(task, id)
        }
        if (task.rerun && open()) start(protocol, task)
        else {
          for (const resolve of task.turnWaiters) resolve()
          task.turnWaiters.clear()
        }
      })
      .catch((error: unknown) => {
        task.promise = null
        owner.fail(error)
      })
  }
  async function joinRoots(roots: Array<ProtocolTask>, onExit?: () => void): Promise<void> {
    // A request queued while a task exits may start its next turn in finally.
    while (roots.some((task) => task.promise !== null))
      await Promise.all(roots.map((task) => task.promise))
    onExit?.()
  }
  return {
    generation,
    stopAdmission() {
      admission.abort(new Error('Delivery admission stopped'))
    },
    terminalDrain() {
      const protocols = owner.protocols()
      const scope = owner.scope(
        protocols.flatMap((protocol) => owner.activeIDs(protocol)),
        protocols,
      )
      owner.seal(scope)
      return scope
    },
    request(protocol, candidates) {
      if (!open()) return
      let task = tasks.get(protocol)
      if (!task) {
        task = {
          candidates,
          promise: null,
          rerun: false,
          expedite: false,
          wake: null,
          admitted: new Set(),
          protected: new Set(),
          turnWaiters: new Set(),
        }
        tasks.set(protocol, task)
      }
      task.candidates = candidates
      task.rerun = true
      start(protocol, task)
    },
    retryNow(protocol) {
      if (!open()) return
      for (const [name, task] of tasks) {
        if (protocol !== undefined && protocol !== name) continue
        task.expedite = true
        task.wake?.()
        task.rerun = true
        start(name, task)
      }
    },
    joinTurn(protocol) {
      const task = tasks.get(protocol)
      if (!task?.promise) return Promise.resolve()
      return new Promise((resolve) => task.turnWaiters.add(resolve))
    },
    admitted() {
      const roots = [...tasks.values()].filter((task) => task.promise !== null)
      // Admissions are included dynamically until these roots settle. Repeated health
      // observations of the same roots can share that scope without retaining more joins.
      for (const observation of observations) {
        if (
          !observation.closed &&
          observation.roots.size === roots.length &&
          roots.every((task) => observation.roots.has(task))
        )
          return observation.scope
      }
      const ids = roots.flatMap((task) =>
        [...task.admitted].filter((id) => owner.status(id)?.lifecycle.kind === 'active'),
      )
      const protocols = [...tasks]
        .filter(([, task]) => roots.includes(task))
        .map(([protocol]) => protocol)
      const scope = owner.scope(ids, protocols)
      scopes.set(scope, roots)
      const observation = { scope, roots: new Set(roots), closed: false }
      observations.add(observation)
      void joinRoots(roots, () => {
        // Close synchronously with the final root check, before a new turn can start.
        observation.closed = true
        observations.delete(observation)
        owner.seal(scope)
      }).catch((error: unknown) => owner.fail(error))
      return scope
    },
    async joinOwnership(scope) {
      const roots = scopes.get(scope)
      if (!roots) throw new TypeError('Executor scope mismatch')
      await joinRoots(roots)
    },
    async transfer(scope, detachProjection) {
      const roots = scopes.get(scope)
      if (!roots) throw new TypeError('Executor scope mismatch')
      await Promise.allSettled(roots.flatMap((task) => [...task.protected]))
      // New registry calls can start after this snapshot; adapter detach is the peer-callback barrier.
      await detachProjection()
    },
  }
}
