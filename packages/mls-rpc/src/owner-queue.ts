import type { SubmitHook } from '@kumiai/rpc'
import { defer, getRetryDelay, toPromise } from '@sozai/async'

import {
  GroupStateConflictError,
  PersistencePhaseError,
  ReentrantOwnershipError,
} from './persistence-errors.js'
import type { OwnershipContextPort } from './persistence-types.js'
import { anySignal } from './runtime.js'

export type { OwnershipContextPort } from './persistence-types.js'

export type OwnerAttempt = {
  readonly id: number
  readonly revoked: boolean
  readonly signal: AbortSignal
  revoke(reason: unknown): void
  assertLive(): void
}
declare const coordinatorBrand: unique symbol
export type CoordinatorToken = { readonly [coordinatorBrand]: true }

export type EntryKind = 'transition' | 'combined' | 'read' | 'command'
export type EntryPhase =
  | 'queued'
  | 'prepare'
  | 'work'
  | 'finalise'
  | 'effects'
  | 'account'
  | 'outcome'
  | 'ambiguous'
  | 'settled'
  | 'released'
export type WriteTarget = 'domain' | 'side' | 'coordinator'
export type OwnerScopes = { ownerDID: string | null; groupID: string | null }
export type ProofOutcome = 'committed' | 'rolled-back'
export type OwnerEntry = {
  readonly kind: EntryKind
  readonly scopes: OwnerScopes
  readonly phase: EntryPhase
  readonly mutationID: string | null
  bindMutationID(mutationID: string): void
  enter(phase: EntryPhase): Promise<void>
  attempt(): OwnerAttempt
  operation<T>(attempt: OwnerAttempt, run: (attempt: OwnerAttempt) => Promise<T>): Promise<T>
  coordinator(attempt: OwnerAttempt): CoordinatorToken
  coordinate<T>(token: CoordinatorToken, run: (attempt: OwnerAttempt) => Promise<T>): Promise<T>
  fail(attempt: OwnerAttempt, error: unknown): void
  readonly rollbackOnly: boolean
  callback<T>(fn: () => T): T
  trackBackend(promise: Promise<unknown>): void
  backendSettled(): Promise<void>
  release(): void
  assertWrite(target: WriteTarget): void
  afterRelease(fn: () => void, options?: { onRollback: true }): void
  onSubmit(hook: SubmitHook): void
  onCommit(fn: () => void): void
  onRollback(fn: () => void): void
  settle(outcome: ProofOutcome): void
  retain(proof: () => Promise<ProofOutcome>): Promise<ProofOutcome>
  retryRolledBack(): Promise<void>
}
export type OwnerQueues = {
  activity(groupID: string, excludingMutationID?: string): { generation: number; pending: number }
  failureSignal: AbortSignal
  run<T>(
    kind: EntryKind,
    scopes: OwnerScopes,
    body: (entry: OwnerEntry) => Promise<T>,
    options?: { mutationID?: string; signal?: AbortSignal },
  ): Promise<T>
  current(): OwnerEntry | undefined
  detached<T>(fn: () => T): T
  bindOwnershipContext(port: OwnershipContextPort | undefined): void
  joinProof(
    owner: { groupID: string } | { ownerDID: string },
    mutationID: string,
  ): Promise<ProofOutcome> | null
  started(scopeKey: string): boolean
  markStarted(scopeKey: string): void
  failStop(error: GroupStateConflictError): void
  readonly failure: GroupStateConflictError | null
}

const attemptCallbacks = new WeakMap<OwnerAttempt, <T>(fn: () => T) => T>()
export function ownerAttemptCallback<T>(attempt: OwnerAttempt, fn: () => T): T {
  const callback = attemptCallbacks.get(attempt)
  if (callback === undefined) throw new PersistencePhaseError('Unregistered owner attempt')
  return callback(fn)
}

const failureSignals = new WeakMap<OwnerEntry, AbortSignal>()

const submissionHooks = new WeakMap<OwnerEntry, Array<SubmitHook>>()
const fenceRefusals = new WeakSet<OwnerAttempt>()

export function ownerAttemptFenceRefused(attempt: OwnerAttempt): boolean {
  return fenceRefusals.has(attempt)
}

export function takeOwnerSubmitHooks(entry: OwnerEntry): Array<SubmitHook> {
  return submissionHooks.get(entry)?.splice(0) ?? []
}

export function ownerEntryFailureSignal(entry: OwnerEntry): AbortSignal | undefined {
  return failureSignals.get(entry)
}

type Slot = { held: boolean; waiters: Array<() => void> }
type Owned = {
  entry: OwnerEntry
  active: boolean
  proof: Promise<ProofOutcome> | null
  drop(error: GroupStateConflictError): void
}

function scopeKey(kind: 'device' | 'group', id: string): string {
  return JSON.stringify([kind, id])
}

export function createOwnerQueues(options?: {
  ownershipContext?: OwnershipContextPort
}): OwnerQueues {
  // Use the currently bound port, even when queues were constructed inside an owner.
  const releasedHooks: Array<() => void> = []
  function dispatchRelease(): void {
    queues.detached(() => {
      void toPromise(() => {
        const hooks = releasedHooks.splice(0)
        for (const hook of hooks) {
          try {
            hook()
          } catch {
            /* Listener exceptions cannot change settlement. */
          }
        }
      })
    })
  }
  const slots = new Map<string, Slot>()
  const entries = new Set<Owned>()
  const activityGenerations = new Map<string, number>()
  const started = new Set<string>()
  const stopped = new AbortController()
  let failure: GroupStateConflictError | null = null
  let port: OwnershipContextPort | undefined
  let marker: OwnerEntry | undefined
  const contextEntries = new WeakMap<object, OwnerEntry>()
  function assertRunning(): void {
    if (failure !== null) throw failure
  }

  function acquire(key: string, signal: AbortSignal): Promise<() => void> {
    if (signal.aborted) return Promise.reject(signal.reason)
    let slot = slots.get(key)
    if (slot === undefined) {
      slot = { held: false, waiters: [] }
      slots.set(key, slot)
    }
    const ownerSlot = slot
    return new Promise((resolve, reject) => {
      const cancel = () => {
        const index = ownerSlot.waiters.indexOf(grant)
        if (index !== -1) ownerSlot.waiters.splice(index, 1)
        signal.removeEventListener('abort', cancel)
        reject(signal.reason)
      }
      const grant = () => {
        signal.removeEventListener('abort', cancel)
        ownerSlot.held = true
        let released = false
        resolve(() => {
          if (released) return
          released = true
          const next = ownerSlot.waiters.shift()
          if (next === undefined) {
            ownerSlot.held = false
            slots.delete(key)
          } else next()
        })
      }
      if (ownerSlot.held) {
        ownerSlot.waiters.push(grant)
        signal.addEventListener('abort', cancel, { once: true })
      } else grant()
    })
  }

  function delay(milliseconds: number): Promise<void> {
    return new Promise((resolve, reject) => {
      const cancel = () => {
        clearTimeout(timer)
        reject(failure)
      }
      const timer = setTimeout(() => {
        stopped.signal.removeEventListener('abort', cancel)
        resolve()
      }, milliseconds)
      stopped.signal.addEventListener('abort', cancel, { once: true })
    })
  }

  const queues: OwnerQueues = {
    get failureSignal() {
      return stopped.signal
    },
    activity(groupID, excludingMutationID) {
      assertRunning()
      let pending = 0
      let excluded = 0
      for (const { entry } of entries) {
        if (entry.kind === 'read' || entry.scopes.groupID !== groupID) continue
        if (
          excluded === 0 &&
          excludingMutationID !== undefined &&
          entry.mutationID === excludingMutationID
        )
          excluded++
        else pending++
      }
      // Rechecks exclude their own still-pending admission, never another entry's completion.
      return { generation: (activityGenerations.get(groupID) ?? 0) - excluded, pending }
    },
    get failure() {
      return failure
    },
    current() {
      let entry = marker
      if (entry === undefined) {
        const token = port?.get()
        if (token !== undefined) entry = contextEntries.get(token)
      }
      return entry?.phase === 'released' ? undefined : entry
    },
    detached(fn) {
      // Unregistered tokens carry no owner identity or authority.
      return port === undefined ? fn() : port.run({}, fn)
    },
    bindOwnershipContext(next) {
      if (next === undefined || next === port) return
      if (port !== undefined)
        throw new TypeError('ownershipContext differs from the port bound to this database')
      if ([...entries].some((owned) => owned.active))
        throw new TypeError('Cannot bind ownershipContext while an owner entry is active')
      port = next
    },
    started(key) {
      return started.has(key)
    },
    markStarted(key) {
      assertRunning()
      started.add(key)
    },
    joinProof(owner, mutationID) {
      for (const owned of entries) {
        const { entry, proof } = owned
        if (
          proof !== null &&
          entry.phase === 'ambiguous' &&
          entry.mutationID === mutationID &&
          ('groupID' in owner
            ? entry.scopes.groupID === owner.groupID
            : entry.scopes.ownerDID === owner.ownerDID)
        )
          return proof
      }
      return null
    },
    failStop(error) {
      if (failure !== null) return
      failure = error
      // Drop every hook queue before rejecting callers or granting any waiter.
      for (const owned of entries) owned.drop(error)
      stopped.abort(error)
    },
    async run(kind, requestedScopes, body, options) {
      assertRunning()
      if (queues.current() !== undefined) {
        throw new ReentrantOwnershipError('Root persistence call inside an owner entry')
      }
      // Keep cancellation per entry so the factory cannot retain completed callers through a promise.
      const { promise: failed, reject: rejectFailure } = defer<never>()
      const scopes = Object.freeze({ ...requestedScopes })
      const binding = anySignal(
        options?.signal === undefined ? [stopped.signal] : [stopped.signal, options.signal],
      )
      const signal = binding.signal
      const releases: Array<() => void> = []
      let mutationID = options?.mutationID ?? null
      let phase: EntryPhase = 'queued'
      let outcome: ProofOutcome | null = null
      let tail = Promise.resolve()
      let closing: Promise<void> | null = null
      let bodyFinished = false
      const afterRelease: Array<() => void> = []
      const afterSettlementRelease: Array<() => void> = []
      const submitHooks: Array<SubmitHook> = []
      const commits: Array<() => void> = []
      const rollbacks: Array<() => void> = []
      const token = Object.freeze({})
      const coordinators = new WeakSet<object>()
      const coordinatorAttempts = new WeakMap<object, OwnerAttempt>()
      const backends = new Set<Promise<void>>()
      let fatal = false
      let attemptID = 0

      function newAttempt() {
        const controller = new AbortController()
        const cancelled = defer<never>()
        void cancelled.promise.catch(() => undefined)
        const attempt: OwnerAttempt = Object.freeze({
          id: ++attemptID,
          get revoked() {
            return controller.signal.aborted
          },
          signal: controller.signal,
          revoke(reason: unknown) {
            if (controller.signal.aborted) return
            controller.abort(reason)
            cancelled.reject(reason)
          },
          assertLive() {
            if (controller.signal.aborted) throw controller.signal.reason
          },
        })
        attemptCallbacks.set(attempt, (fn) => entry.callback(fn))
        return { attempt, cancelled: cancelled.promise }
      }
      let currentAttempt = newAttempt()
      const cancelAttempt = () =>
        currentAttempt.attempt.revoke(
          failure ?? new PersistencePhaseError('Owner attempt cancelled', { cause: signal.reason }),
        )
      signal.addEventListener('abort', cancelAttempt)

      function release(): void {
        if (phase === 'released') return
        phase = 'released'
        currentAttempt.attempt.revoke(failure ?? new PersistencePhaseError('Owner entry released'))
        signal.removeEventListener('abort', cancelAttempt)
        binding.dispose()
        entries.delete(owned)
        if (kind !== 'read' && scopes.groupID !== null)
          activityGenerations.set(
            scopes.groupID,
            (activityGenerations.get(scopes.groupID) ?? 0) + 1,
          )
        for (const unlock of releases.reverse()) unlock()
        releases.length = 0
        if (outcome === 'committed' && failure === null) {
          releasedHooks.push(...afterRelease)
          if (afterRelease.length !== 0) dispatchRelease()
        }
        if (outcome !== null && failure === null) {
          releasedHooks.push(...afterSettlementRelease)
          if (afterSettlementRelease.length !== 0) dispatchRelease()
        }
        afterRelease.length = 0
        afterSettlementRelease.length = 0
        submitHooks.length = 0
      }

      function releaseSettled(): void {
        if (bodyFinished && phase === 'settled') release()
      }

      function assertLive(): void {
        assertRunning()
        if (phase === 'released') throw new PersistencePhaseError('Owner entry released')
      }

      function register<THook>(hooks: Array<THook>, hook: THook): void {
        assertLive()
        if (
          phase === 'outcome' ||
          phase === 'ambiguous' ||
          phase === 'settled' ||
          closing !== null
        ) {
          throw new PersistencePhaseError('Hook registration expired')
        }
        hooks.push(hook)
      }

      function reserve<T>(
        attempt: OwnerAttempt,
        run: (attempt: OwnerAttempt) => Promise<T>,
      ): Promise<T> {
        const cancelled = currentAttempt.cancelled
        const result = tail
          .then(() => {
            assertLive()
            attempt.assertLive()
            return entry.callback(() => run(attempt))
          })
          .then((value) => {
            attempt.assertLive()
            return value
          })
        const pending = Promise.race([result, cancelled, failed])
        // Registration owns its drain even while the reservation waits for the lock.
        tail = pending.then(
          () => undefined,
          () => undefined,
        )
        return pending
      }

      function assertAttempt(attempt: OwnerAttempt): void {
        assertLive()
        if (attempt !== currentAttempt.attempt || attempt.revoked)
          throw new PersistencePhaseError('Owner attempt expired')
        if (closing !== null) throw new PersistencePhaseError('Phase is already changing')
      }

      const entry: OwnerEntry = {
        kind,
        scopes,
        get mutationID() {
          return mutationID
        },
        bindMutationID(next) {
          assertLive()
          if (
            phase !== 'work' ||
            mutationID !== null ||
            typeof next !== 'string' ||
            next.length === 0
          )
            throw new PersistencePhaseError('Cannot bind mutation ID')
          mutationID = next
        },
        get phase() {
          return phase
        },
        attempt() {
          return currentAttempt.attempt
        },
        operation(attempt, run) {
          try {
            assertAttempt(attempt)
            if (!['prepare', 'work', 'effects'].includes(phase))
              throw new PersistencePhaseError(`Cannot operate in ${phase}`)
          } catch (error) {
            return Promise.reject(error)
          }
          return reserve(attempt, run)
        },
        coordinator(attempt) {
          assertLive()
          if (attempt !== currentAttempt.attempt || attempt.revoked)
            throw new PersistencePhaseError('Owner attempt expired')
          const token = Object.freeze({}) as CoordinatorToken
          coordinators.add(token)
          coordinatorAttempts.set(token, attempt)
          return token
        },
        coordinate(token, run) {
          let attempt: OwnerAttempt
          try {
            assertLive()
            const bound = coordinatorAttempts.get(token)
            if (!coordinators.has(token) || bound === undefined)
              throw new PersistencePhaseError('Invalid coordinator token')
            assertAttempt(bound)
            if (phase !== 'finalise' && phase !== 'account')
              throw new PersistencePhaseError(`Cannot coordinate in ${phase}`)
            attempt = bound
          } catch (error) {
            return Promise.reject(error)
          }
          return reserve(attempt, run)
        },
        fail(attempt, _error) {
          if (attempt !== currentAttempt.attempt || attempt.revoked) return
          fatal = true
        },
        get rollbackOnly() {
          return fatal
        },
        callback(fn) {
          const previous = marker
          marker = entry
          try {
            return port === undefined ? fn() : port.run(token, fn)
          } finally {
            marker = previous
          }
        },
        trackBackend(promise) {
          const settled = promise.then(
            () => undefined,
            () => undefined,
          )
          backends.add(settled)
          void settled.then(() => backends.delete(settled))
        },
        async backendSettled() {
          while (backends.size !== 0) await Promise.all(backends)
        },
        release,
        async enter(next) {
          assertLive()
          if (closing !== null) throw new PersistencePhaseError('Phase is already changing')
          const allowed =
            (kind !== 'command' || (phase === 'queued' && next === 'prepare')) &&
            ((phase === 'queued' && (next === 'prepare' || (kind === 'read' && next === 'work'))) ||
              (phase === 'prepare' && next === 'work') ||
              (phase === 'work' && next === 'finalise') ||
              (phase === 'finalise' && next === 'effects') ||
              (phase === 'effects' && next === 'account') ||
              (['prepare', 'work', 'finalise', 'effects', 'account'].includes(phase) &&
                next === 'outcome') ||
              (phase === 'outcome' && kind !== 'read' && (next === 'work' || next === 'ambiguous')))
          if (!allowed) throw new PersistencePhaseError(`Cannot enter ${next} from ${phase}`)
          // Stop new reservations immediately, but let started operations finish in their phase.
          closing = tail.then(() => {
            assertLive()
            if (phase === 'outcome' && next === 'work') {
              currentAttempt.attempt.revoke(new PersistencePhaseError('Owner attempt retried'))
              currentAttempt = newAttempt()
              fatal = false
              submitHooks.length = 0
            }
            phase = next
            closing = null
          })
          await Promise.race([closing, failed])
        },
        assertWrite(target) {
          assertLive()
          const allowed =
            target === 'domain'
              ? phase === 'work'
              : target === 'side'
                ? phase === 'work' || phase === 'effects'
                : phase === 'finalise' || phase === 'account'
          if (!allowed) throw new PersistencePhaseError(`Cannot write ${target} in ${phase}`)
        },
        afterRelease(fn, options) {
          register(options?.onRollback ? afterSettlementRelease : afterRelease, fn)
        },
        onSubmit(hook) {
          const attempt = currentAttempt.attempt
          const validate = hook.validate
          register(submitHooks, {
            ...hook,
            ...(validate === undefined
              ? {}
              : {
                  validate(context) {
                    try {
                      validate(context)
                    } catch (error) {
                      fenceRefusals.add(attempt)
                      throw error
                    }
                  },
                }),
          })
        },
        onCommit(fn) {
          register(commits, fn)
        },
        onRollback(fn) {
          register(rollbacks, fn)
        },
        settle(next) {
          assertRunning()
          if (outcome !== null) {
            if (outcome !== next)
              throw new GroupStateConflictError('Contradicting owner settlement')
            return
          }
          assertLive()
          if (
            kind === 'command' ? phase !== 'prepare' : phase !== 'outcome' && phase !== 'ambiguous'
          ) {
            throw new PersistencePhaseError(`Cannot settle in ${phase}`)
          }
          outcome = next
          submitHooks.length = 0
          phase = 'settled'
          if (kind === 'command')
            currentAttempt.attempt.revoke(new PersistencePhaseError('Command settled'))
          const hooks = (next === 'committed' ? commits : rollbacks).slice()
          commits.length = 0
          rollbacks.length = 0
          entry.callback(() => {
            for (const hook of hooks) {
              if (failure !== null) break
              try {
                hook()
              } catch {
                /* Hook exceptions cannot change the proven outcome. */
              }
            }
          })
          releaseSettled()
        },
        async retryRolledBack() {
          assertLive()
          if (
            kind === 'command' ||
            phase !== 'settled' ||
            outcome !== 'rolled-back' ||
            bodyFinished ||
            closing !== null
          )
            throw new PersistencePhaseError('Retry requires settled rollback')
          await entry.backendSettled()
          await tail
          assertLive()
          currentAttempt.attempt.revoke(new PersistencePhaseError('Owner attempt retried'))
          currentAttempt = newAttempt()
          fatal = false
          outcome = null
          owned.proof = null
          afterRelease.length = 0
          afterSettlementRelease.length = 0
          submitHooks.length = 0
          phase = 'work'
        },
        retain(proof) {
          assertLive()
          if (
            kind === 'read' ||
            kind === 'command' ||
            (phase !== 'outcome' && phase !== 'ambiguous')
          ) {
            throw new PersistencePhaseError(`Cannot retain ${kind} in ${phase}`)
          }
          if (owned.proof !== null) return owned.proof
          phase = 'ambiguous'
          const resolveProof = async (): Promise<ProofOutcome> => {
            let milliseconds = 100
            for (;;) {
              assertRunning()
              let proven: ProofOutcome
              try {
                proven = await entry.callback(proof)
              } catch {
                assertRunning()
                await delay(milliseconds)
                milliseconds = getRetryDelay(
                  {
                    maxAttempts: 1,
                    backoff: {
                      initialMs: milliseconds,
                      multiplier: 2,
                      maxMs: 15_000,
                      jitter: false,
                    },
                  },
                  2,
                )
                continue
              }
              assertRunning()
              entry.settle(proven)
              return proven
            }
          }
          owned.proof = Promise.race([resolveProof(), failed])
          void owned.proof.catch(() => undefined)
          return owned.proof
        },
      }
      submissionHooks.set(entry, submitHooks)
      contextEntries.set(token, entry)
      failureSignals.set(entry, stopped.signal)
      const owned: Owned = {
        entry,
        active: false,
        proof: null,
        drop(error) {
          submitHooks.length = 0
          commits.length = 0
          rollbacks.length = 0
          afterRelease.length = 0
          afterSettlementRelease.length = 0
          // Backend completion owns already-started work; no new reservation may run.
          currentAttempt.attempt.revoke(error)
          release()
          rejectFailure(error)
        },
      }
      entries.add(owned)
      if (kind !== 'read' && scopes.groupID !== null)
        activityGenerations.set(scopes.groupID, (activityGenerations.get(scopes.groupID) ?? 0) + 1)

      async function cleanup(): Promise<void> {
        if (failure !== null || owned.proof !== null) return
        if (kind === 'read' || kind === 'command') {
          release()
          return
        }
        if (phase !== 'settled') {
          if (phase === 'queued') await entry.enter('prepare')
          if (closing !== null) await closing
          if (entry.phase !== 'settled' && entry.phase !== 'outcome') await entry.enter('outcome')
          if (entry.phase !== 'settled') entry.settle('rolled-back')
        }
        releaseSettled()
      }

      const execute = async () => {
        try {
          if (scopes.ownerDID !== null) {
            releases.push(await acquire(scopeKey('device', scopes.ownerDID), signal))
            if (signal.aborted) throw signal.reason
          }
          if (scopes.groupID !== null) {
            releases.push(await acquire(scopeKey('group', scopes.groupID), signal))
            if (signal.aborted) throw signal.reason
          }
          assertRunning()
          owned.active = true
        } catch (error) {
          release()
          throw error
        }
        try {
          const value = await entry.callback(() => body(entry))
          if (kind !== 'read' && phase !== 'settled' && owned.proof === null) {
            throw new PersistencePhaseError('Owner body finished without settlement')
          }
          return value
        } finally {
          bodyFinished = true
          releaseSettled()
          // A rejected caller need not await its suspended operations; ownership still does.
          void cleanup().catch(() => undefined)
        }
      }
      return Promise.race([execute(), failed])
    },
  }
  queues.bindOwnershipContext(options?.ownershipContext)
  return queues
}
