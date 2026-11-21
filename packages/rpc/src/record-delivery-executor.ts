import { defer, onAbort } from '@sozai/async'

import type { PendingAppFrame } from './crypto.js'
import type {
  DeliveryRecordStatus,
  DeliveryScope,
  FinishDebt,
  ProtocolSnapshot,
  RecordDeliveryOwner,
} from './record-delivery-owner.js'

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
export type DeliveryAdapter = {
  /** Withdrawing a local projection stops new turns; an admitted claim finishes its turn. */
  isActive?(): boolean
  snapshot(protocol: string, known: ReadonlyArray<string>, read: number): Promise<ProtocolSnapshot>
  claim<T>(protocol: string, work: () => Promise<T>): Promise<T>
  deliver(record: PendingAppFrame): Promise<void>
  finish(debt: FinishDebt): Promise<FinishResult>
  finishRevision(): FinishRevision
  waitForFinishChange(after: FinishRevision, signal: AbortSignal): Promise<FinishRevision>
  waitingDelay?(protocol: string): number | undefined
  dispatchRetry?(protocol: string): { initialMs: number; maxMs: number }
  readonly failureSignal?: AbortSignal
}
export type DeliveryCandidate = Readonly<{ id: string; eligible: () => boolean }>
export type DeliveryExecutor = {
  request(protocol: string, candidates: () => ReadonlyArray<DeliveryCandidate>): void
  retryNow(protocol?: string): void
  /** Joins one requested protocol turn, excluding subsequent retry delays. */
  joinTurn(protocol: string): Promise<void>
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

type ProtocolTask = {
  candidates(): ReadonlyArray<DeliveryCandidate>
  promise: Promise<void> | null
  rerun: boolean
  expedite: boolean
  wake: (() => void) | null
  admitted: Set<string>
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
  const lifetime = new AbortController()
  const tasks = new Map<string, ProtocolTask>()
  const scopes = new WeakMap<DeliveryScope, Array<ProtocolTask>>()
  const observations = new Set<{ scope: DeliveryScope; roots: Set<ProtocolTask> }>()
  const stop = () => {
    owner.fail(adapter.failureSignal?.reason)
    lifetime.abort(adapter.failureSignal?.reason)
  }
  onAbort(adapter.failureSignal, stop)
  // An unsealed empty scope observes only terminal failure, never record health.
  const terminal = owner.scope([], [])
  void owner.join(terminal).catch((error: unknown) => lifetime.abort(error))

  function open(): boolean {
    if (owner.isFailed() && !lifetime.signal.aborted) lifetime.abort()
    return !lifetime.signal.aborted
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
  async function pause(task: ProtocolTask, delay: number): Promise<void> {
    if (!open()) return
    const ready = defer<void>()
    const wake = () => ready.resolve()
    task.wake = wake
    const timer = setTimeout(wake, Math.max(0, delay))
    const unsubscribe = onAbort(lifetime.signal, wake)
    try {
      await ready.promise
    } finally {
      clearTimeout(timer)
      unsubscribe()
      if (task.wake === wake) task.wake = null
    }
  }
  async function finish(entry: DeliveryRecordStatus, task: ProtocolTask): Promise<void> {
    let delay = retry.finishInitialMs
    while (open()) {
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
        let result = await adapter.finish(finishDebt)
        while (result.kind === 'deferred' && open()) {
          await adapter.waitForFinishChange(result.revision, lifetime.signal)
          if (!open()) return
          result = await adapter.finish(finishDebt)
        }
        if (result.kind === 'settled') {
          owner.finishSucceeded(token)
          if (owner.status(entry.id)?.lifecycle.kind === 'settled') task.admitted.delete(entry.id)
        }
        return
      } catch (error) {
        if (!open()) return
        owner.finishFailed(token, error, now() + delay)
        await pause(task, delay)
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
    function refreshPolicy(): void {
      const next = adapter.dispatchRetry?.(protocol)
      if (!next || (next.initialMs === policy.initialMs && next.maxMs === policy.maxMs)) return
      policy = next
      dispatchDelay = next.initialMs
      discoveryDelay = next.initialMs
    }
    while (open()) {
      task.rerun = false
      if (adapter.isActive?.() === false) return
      refreshPolicy()
      let retryAt: number | null = null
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
            if (!task.expedite && work.nextRetryAt !== null && work.nextRetryAt > now()) {
              retryAt = work.nextRetryAt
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
              await adapter.deliver(record)
            } catch (error) {
              failure = { error }
            }
            if (!open()) return
            // Resolve committed completion before classifying a handler rejection.
            while (open()) {
              try {
                read = owner.version()
                await reconcile(protocol, failure === null ? entry.id : undefined)
                freshVersion = owner.version()
                discoveryDelay = policy.initialMs
                break
              } catch (error) {
                if (!(error instanceof DeliverySnapshotPending))
                  owner.discoveryFailed(protocol, read, error)
                await pause(task, discoveryDelay)
                discoveryDelay = Math.min(policy.maxMs, discoveryDelay * 2)
              }
            }
            if (!open()) return
            const current = owner.status(entry.id)
            if (!current || current.lifecycle.kind === 'settled') {
              task.admitted.delete(entry.id)
              dispatchDelay = policy.initialMs
              task.rerun = true
              return
            }
            if (current.lifecycle.kind === 'active' && current.lifecycle.phase === 'finishing') {
              if (failure !== null)
                owner.attemptFailed(token, failure.error, now() + retry.finishInitialMs)
              await finish(current, task)
              freshVersion = -1
              dispatchDelay = policy.initialMs
              task.rerun = true
              return
            }
            refreshPolicy()
            const error = failure?.error ?? new Error('Delivery completion remains pending')
            owner.attemptFailed(
              token,
              failure === null ? error : failure.error,
              now() + dispatchDelay,
            )
            if (task.expedite && !expeditedReadmission) {
              expeditedReadmission = true
              // A dispatcher replacement requested during this attempt gets one immediate
              // admission under the same claim, with a fresh token and eligibility check.
              freshVersion = owner.version()
              selected--
              continue
            }
            // Retain a new request for the next claim; releasing this claim provides fairness.
            retryAt = now() + dispatchDelay
            dispatchDelay = Math.min(policy.maxMs, dispatchDelay * 2)
            return
          }
        })
      } catch (error) {
        if (!open()) return
        if (!(error instanceof DeliverySnapshotPending))
          owner.discoveryFailed(protocol, read, error)
        retryAt = now() + discoveryDelay
        discoveryDelay = Math.min(policy.maxMs, discoveryDelay * 2)
      }
      for (const resolve of task.turnWaiters) resolve()
      task.turnWaiters.clear()
      if (!open()) return
      if (retryAt !== null) {
        if (!task.expedite) await pause(task, retryAt - now())
      } else if (!task.rerun) {
        const delay = adapter.waitingDelay?.(protocol)
        if (delay === undefined) return
        await pause(task, delay)
      }
    }
  }
  function start(protocol: string, task: ProtocolTask): void {
    if (task.promise !== null || !open()) return
    task.promise = Promise.resolve()
      .then(() => run(protocol, task))
      .catch((error: unknown) => owner.fail(error))
      .finally(() => {
        task.promise = null
        for (const id of task.admitted) {
          if (owner.status(id)?.lifecycle.kind !== 'active') task.admitted.delete(id)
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
  async function joinRoots(roots: Array<ProtocolTask>): Promise<void> {
    // A request queued while a task exits may start its next turn in finally.
    while (roots.some((task) => task.promise !== null))
      await Promise.all(roots.map((task) => task.promise))
  }
  return {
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
          turnWaiters: new Set(),
        }
        tasks.set(protocol, task)
      }
      task.candidates = candidates
      task.rerun = true
      start(protocol, task)
    },
    retryNow(protocol) {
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
      const ids = roots.flatMap((task) =>
        [...task.admitted].filter((id) => owner.status(id)?.lifecycle.kind === 'active'),
      )
      const protocols = [...tasks]
        .filter(([, task]) => roots.includes(task))
        .map(([protocol]) => protocol)
      const scope = owner.scope(ids, protocols)
      scopes.set(scope, roots)
      const observation = { scope, roots: new Set(roots) }
      observations.add(observation)
      void joinRoots(roots)
        .then(() => {
          observations.delete(observation)
          owner.seal(scope)
        })
        .catch((error: unknown) => owner.fail(error))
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
      await joinRoots(roots)
      await detachProjection()
    },
  }
}
