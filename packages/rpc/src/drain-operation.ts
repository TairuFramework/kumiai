import { getRetryDelay } from '@sozai/async'
import { canonicalStringify } from '@sozai/codec'

import type { EvictionReport } from './admission.js'
import { AppDrainSupersededError } from './app-drain-giveup.js'
import type { GroupKey } from './control/types.js'
import type { AppDrainExemption, ExemptionScope } from './crypto.js'
import { compareLogPositions } from './cursor.js'
import type { PendingAppDrain } from './drain-coordinator.js'

export type DrainCandidateSlot = 'control' | 'source'
export type DrainRetirement =
  | 'adopted'
  | 'obsolete-source'
  | 'replaced'
  | 'cancelled'
  | 'failed'
  | 'disposed'

export type SelectionKey = Readonly<{
  key: GroupKey
  lifecycleGeneration: number
  transition: string
}>
export type DrainOperationHandle = Readonly<{ selection: SelectionKey; generation: number }>
export type DrainOperationPhase =
  | 'collecting'
  | 'covered'
  | 'retryingSubmission'
  | 'exempted'
  | 'adopted'
  | 'superseded'
  | 'failed'
  | 'closed'
export type DrainProgress = {
  frontier: string | null
  prefixUnknown: boolean
  proof: {
    generation: number
    health: number
    targetHead: string | null
    complete: boolean
    exempted: boolean
  }
  reason: PendingAppDrain['topics'][number]['reason'] | 'budget'
}
export type DrainExecution = Readonly<{
  attempts: number
  backoffMs: number
  nextRetryAt: number | null
  running: boolean
  rerun: boolean
}>
export type DrainOperation = {
  readonly handle: DrainOperationHandle
  readonly report: Readonly<EvictionReport>
  readonly progress: Map<string, DrainProgress>
  enqueueGiveUp(work: () => Promise<void>): Promise<void>
  giveUpDecisions(
    key: string,
    scopes: () => ReadonlyArray<ExemptionScope>,
    cause: AppDrainExemption['cause'],
  ): ReadonlyArray<AppDrainExemption>
  finishGiveUp(key: string): void
  decisionCommitted(id: string): boolean
  commitDecision(id: string): void
  traversalRevision(): number
  interruptTraversal(): void
  phase(): DrainOperationPhase
  execution(): DrainExecution
  requestRetry(delayMs: number): void
  retryNow(): void
  runTurn(): Promise<void>
  hasRunnableWork(): boolean
  proofGeneration(): number
  invalidateProof(health: number, justCovered?: string): void
  advanceFrontier(obligation: string, frontier: string | null): void
  transition(phase: DrainOperationPhase, failure?: { error: unknown }): void
  detail(): PendingAppDrain | null
  assertActive(handle: DrainOperationHandle): void
}

// Scope data is portable; copy its nested records without requiring structuredClone.
function copyScope(scope: ExemptionScope): ExemptionScope {
  if (scope.kind === 'topics')
    return { kind: 'topics', topics: scope.topics.map((topic) => ({ ...topic })) }
  if (scope.kind === 'source') return { kind: 'source', key: { ...scope.key } }
  return { ...scope }
}

function selectionKey(selection: SelectionKey): string {
  return canonicalStringify([
    selection.key.groupID,
    selection.key.incarnation,
    selection.lifecycleGeneration,
    selection.transition,
  ])
}

function operationKey(handle: DrainOperationHandle): string {
  const { key, lifecycleGeneration, transition } = handle.selection
  return canonicalStringify([
    key.groupID,
    key.incarnation,
    lifecycleGeneration,
    transition,
    handle.generation,
  ])
}

export function createDrainOperation(params: {
  handle: DrainOperationHandle
  report: EvictionReport
  now: () => number
  run: (handle: DrainOperationHandle) => Promise<void>
  wake: () => void
}): DrainOperation {
  if (selectionKey(params.handle.selection) !== selectionKey(params.report)) {
    throw new AppDrainSupersededError()
  }
  const handle: DrainOperationHandle = Object.freeze({
    selection: Object.freeze({
      ...params.handle.selection,
      key: Object.freeze({ ...params.handle.selection.key }),
    }),
    generation: params.handle.generation,
  })
  const report: Readonly<EvictionReport> = Object.freeze({
    ...params.report,
    key: Object.freeze({ ...params.report.key }),
    evicted: [...params.report.evicted],
  })
  Object.freeze(report.evicted)
  const identity = operationKey(handle)
  const progress = new Map<string, DrainProgress>()
  let phase: DrainOperationPhase = 'collecting'
  let attempts = 0
  let backoffMs = 100
  let nextRetryAt: number | null = null
  let running = false
  let rerun = false
  let traversalRevision = 0
  let proofGeneration = 0
  let health = 0
  let failure: { error: unknown } | undefined

  let giveUpTail: Promise<void> = Promise.resolve()
  const decisions = new Map<string, ReadonlyArray<AppDrainExemption>>()
  const committedDecisions = new Set<string>()
  const retired = () => phase === 'adopted' || phase === 'superseded' || phase === 'closed'
  const eligible = () => phase === 'collecting' || phase === 'retryingSubmission'
  const hasRunnableWork = () => eligible() && (nextRetryAt === null || nextRetryAt <= params.now())
  const requestRetry = (delayMs: number) => {
    if (!eligible()) return
    const next = params.now() + delayMs
    if (nextRetryAt !== null && nextRetryAt <= next) return
    nextRetryAt = next
    if (running) {
      if (delayMs === 0) rerun = true
      return
    }
    params.wake()
  }

  return Object.freeze({
    handle,
    report,
    progress,
    enqueueGiveUp: (work: () => Promise<void>) => {
      const next = giveUpTail.then(work)
      giveUpTail = next.catch(() => {})
      return next
    },
    giveUpDecisions: (key, scopes, cause) => {
      let frozen = decisions.get(key)
      if (frozen === undefined) {
        frozen = scopes().map((scope) => ({
          id: globalThis.crypto.randomUUID(),
          key: { ...report.key },
          transition: report.transition,
          scope: copyScope(scope),
          cause,
          at: params.now(),
        }))
        decisions.set(key, frozen)
      }
      return frozen
    },
    finishGiveUp: (key) => {
      decisions.delete(key)
    },
    decisionCommitted: (id) => committedDecisions.has(id),
    commitDecision: (id) => {
      committedDecisions.add(id)
    },
    traversalRevision: () => traversalRevision,
    interruptTraversal: () => {
      traversalRevision++
    },
    phase: () => phase,
    execution: () => Object.freeze({ attempts, backoffMs, nextRetryAt, running, rerun }),
    requestRetry,
    retryNow: () => {
      if (!eligible()) return
      backoffMs = 100
      requestRetry(0)
    },
    runTurn: async () => {
      if (!eligible()) return
      if (running) return
      if (!hasRunnableWork()) {
        // An early queue turn consumes no attempt and must preserve this operation's wake.
        params.wake()
        return
      }
      running = true
      nextRetryAt = null
      attempts++
      try {
        await params.run(handle)
        if (phase !== 'failed') failure = undefined
      } catch (error) {
        if (!retired() && phase !== 'failed') {
          failure = { error }
          for (const item of progress.values()) item.reason = 'fetch-failed'
        }
      } finally {
        running = false
        const delay = rerun ? 0 : backoffMs
        rerun = false
        if (eligible()) {
          nextRetryAt = Math.min(nextRetryAt ?? Number.POSITIVE_INFINITY, params.now() + delay)
          if (delay !== 0) {
            backoffMs = getRetryDelay(
              {
                maxAttempts: 1,
                backoff: { initialMs: backoffMs, multiplier: 2, maxMs: 15_000, jitter: false },
              },
              2,
            )
          }
          // Publish the wake only after execution and retry state are ready for reentry.
          params.wake()
        }
      }
    },
    hasRunnableWork,
    proofGeneration: () => proofGeneration,
    invalidateProof: (nextHealth: number, justCovered?: string) => {
      if (nextHealth === health) return
      health = nextHealth
      proofGeneration++
      for (const [id, item] of progress) {
        item.proof.generation = proofGeneration
        item.proof.health = health
        if (id === justCovered) continue
        item.proof.targetHead = null
        item.proof.complete = false
        item.proof.exempted = false
      }
    },
    advanceFrontier: (obligation: string, frontier: string | null) => {
      const item = progress.get(obligation)
      if (item === undefined) throw new Error('Unknown drain obligation')
      if (
        frontier !== null &&
        (item.frontier === null || compareLogPositions(frontier, item.frontier) > 0)
      ) {
        item.frontier = frontier
      }
    },
    transition: (next: DrainOperationPhase, failed?: { error: unknown }) => {
      if (retired() || phase === 'failed') {
        if (next !== phase) throw new AppDrainSupersededError()
        return
      }
      phase = next
      if (failed !== undefined) failure = { error: failed.error }
      if (!eligible()) {
        nextRetryAt = null
        rerun = false
      }
    },
    detail: (): PendingAppDrain | null => {
      if (!eligible() && phase !== 'failed') return null
      const topics: PendingAppDrain['topics'] = []
      for (const [id, item] of progress) {
        if (item.proof.exempted) continue
        const [, , , , protocol, segmentAnchorEpoch, topicID] = JSON.parse(id) as [
          string,
          number,
          number,
          string,
          string,
          number | null,
          string,
        ]
        topics.push({
          protocol,
          topicID,
          segmentAnchorEpoch,
          after: item.frontier,
          targetHead: item.proof.targetHead,
          reason: item.reason === 'budget' ? 'fetching' : item.reason,
        })
      }
      return {
        kind: 'pending-app-drain',
        key: { ...report.key },
        transition: report.transition,
        path: report.path,
        fromEpoch: report.fromEpoch,
        toEpoch: report.toEpoch,
        evicted: [...report.evicted],
        topics,
        attempts,
        nextRetryAt,
        ...(failure === undefined ? {} : { lastError: failure.error }),
      }
    },
    assertActive: (candidate: DrainOperationHandle) => {
      if (retired() || operationKey(candidate) !== identity) throw new AppDrainSupersededError()
    },
  })
}
