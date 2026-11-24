import type { StoredMessage } from '@kumiai/hub-protocol'
import { onAbort, ScheduledTimeout } from '@sozai/async'
import { canonicalStringify } from '@sozai/codec'

import type { AdmissionContext, CoverageToken, EvictionReport } from './admission.js'
import {
  type AppDrainSkipParams,
  AppDrainSourceUnreadableError,
  AppDrainSupersededError,
  AppDrainUnknownExtentError,
} from './app-drain-giveup.js'
import { APP_PULL_DEADLINE_MS, type AppLane, type DrainAuthority } from './app-lane.js'
import type { AppDrainExemption, AppDrainNotice, ExemptionScope, GroupCrypto } from './crypto.js'
import { compareLogPositions } from './cursor.js'
import {
  createObligationSet,
  enumerateObligations,
  type Occurrence,
  obligationKey,
} from './drain-obligations.js'
import {
  createDrainOperation,
  type DrainCandidateSlot,
  type DrainOperation,
  type DrainOperationHandle,
  type DrainProgress,
  type DrainRetirement,
} from './drain-operation.js'
import { createOperationLeases, type OperationLeases } from './drain-operation-leases.js'
import { createDrainReservation } from './drain-reservation.js'
import { runDrainAttempt } from './drain-traversal.js'
import type { DurableClock } from './durable-clock.js'
import type { HubMux } from './hub-mux.js'
import { APP_DRAIN_FRAME_BYTES, APP_DRAIN_SOFT_BUDGET_BYTES } from './intake-budget.js'
import type { OpenOnceInventory } from './open-once.js'

export type { DrainCandidateSlot, DrainRetirement } from './drain-operation.js'

export type PendingAppDrain = {
  kind: 'pending-app-drain'
  key: EvictionReport['key']
  transition: string
  path: EvictionReport['path']
  fromEpoch: number
  toEpoch: number
  evicted: Array<number>
  topics: Array<{
    protocol: string
    topicID: string
    segmentAnchorEpoch: number | null
    after: string | null
    targetHead: string | null
    reason:
      | 'fetching'
      | 'fetch-failed'
      | 'fetch-stalled'
      | 'fetch-capacity'
      | 'opening'
      | 'storage-failed'
      | 'source-unreadable'
      | 'held'
      | 'prefix-unknown'
      | 'fence-retry'
      | 'observation-lost'
  }>
  attempts: number
  nextRetryAt: number | null
  lastError?: unknown
}
export class AppDrainCoordinatorDisposedError extends Error {
  override name = 'AppDrainCoordinatorDisposedError'
  constructor() {
    super('App drain coordinator is disposed')
  }
}
export type DrainCoordinator = {
  operation(report: EvictionReport): DrainOperationHandle
  findOperation(report: EvictionReport): DrainOperationHandle | undefined
  reportFor(handle: DrainOperationHandle): EvictionReport | undefined
  handles(): Array<DrainOperationHandle>
  candidate(slot: DrainCandidateSlot): DrainOperationHandle | undefined
  selectCandidate(slot: DrainCandidateSlot, report: EvictionReport): DrainOperationHandle
  focus(handle: DrainOperationHandle): void
  retire(handle: DrainOperationHandle, reason: DrainRetirement, failure?: { error: unknown }): void
  cancel(handle: DrainOperationHandle, failure?: { error: unknown }): void
  contextFor(handle: DrainOperationHandle): AdmissionContext
  captureCancellation(handle: DrainOperationHandle): () => void
  onRetired(listener: (handle: DrainOperationHandle, reason: DrainRetirement) => void): () => void
  refreshExemptions(): Promise<void>
  giveUp(
    cause: AppDrainExemption['cause'],
    options?: AppDrainSkipParams,
    handle?: DrainOperationHandle,
  ): Promise<void>
  giveUpOperation(
    handle: DrainOperationHandle,
    scopes: ReadonlyArray<ExemptionScope>,
    cause: AppDrainExemption['cause'],
  ): Promise<void>
  drop(frame: { frameID: string; topicID: string; position: string }): Promise<void>
  context(): AdmissionContext
  yielded(handle: DrainOperationHandle): void
  retrySubmission(handle: DrainOperationHandle, error: unknown): void
  retryNow(): void
  detail(): PendingAppDrain | null
  onSettled(listener: () => void): () => void
  onAuthorityChanged(listener: (authority: DrainAuthority | 'cancelled') => void): () => void
  dispose(): void
}

type SelectedOperation = {
  set: ReturnType<typeof createObligationSet>
  exemptions: Array<AppDrainExemption>
  exemptionVersion: number
  exemptionRead: number
  operation: DrainOperation
  leases: OperationLeases
  timer?: ScheduledTimeout
  lastError?: unknown
  closedDetail?: PendingAppDrain
  selectedAt: number
  fenceRetry: boolean
  validationRefused: boolean
}
export function createDrainCoordinator(params: {
  frozenEpoch?: () => number
  unreadableSource?: () => boolean
  mux: HubMux
  key?: EvictionReport['key']
  lane: Pick<AppLane, 'retentionDrain' | 'heldFrames'>
  crypto: GroupCrypto
  durableClock?: DurableClock
  holdCheckpoints?: () => () => void
  relevantProtocols: Set<string>
  initialised: Promise<void>
  now: () => number
  openOnce?: OpenOnceInventory
  isAdopted?: (report: EvictionReport) => Promise<boolean>
  onAbandoned?: (notice: AppDrainNotice) => void
}): DrainCoordinator {
  const { mux, lane, crypto } = params
  const observedEpoch = (bytes: Uint8Array): number | null => {
    const epoch = crypto.frameEpoch(bytes)
    const frozen = params.frozenEpoch?.()
    return frozen !== undefined && epoch !== null && epoch > frozen ? null : epoch
  }
  const view = lane.retentionDrain()
  const holder = mux.retainedIngress()
  const reservation = createDrainReservation({
    budget: holder.budget,
    softBudget: APP_DRAIN_SOFT_BUDGET_BYTES,
    frameBytes: APP_DRAIN_FRAME_BYTES,
  })
  const closeReservation = () => {
    if (
      ![...operations.values()].some(
        ({ operation }) =>
          !retired.has(operation.handle) &&
          (operation.phase() === 'collecting' || operation.phase() === 'retryingSubmission'),
      )
    )
      reservation.close()
  }
  const identifyFrame = holder.budget.identifyFrame
  let focused: SelectedOperation | undefined
  let generation = 0
  let selectionOrder = 0
  const operations = new Map<DrainOperationHandle, SelectedOperation>()
  const candidates = new Map<DrainCandidateSlot, DrainOperationHandle>()
  const retireListeners = new Set<(handle: DrainOperationHandle, reason: DrainRetirement) => void>()
  const activated = new WeakSet<DrainOperationHandle>()
  const retired = new WeakSet<DrainOperationHandle>()
  const closing = new WeakSet<DrainOperationHandle>()
  const tokenCounts = new WeakMap<DrainOperationHandle, number>()
  const contexts = new WeakMap<DrainOperationHandle, AdmissionContext>()
  const emptyProgress = new Map<string, DrainProgress>()
  const progress = (captured: SelectedOperation | undefined) =>
    captured?.operation.progress ?? emptyProgress
  const waiting = (captured: SelectedOperation | undefined) =>
    captured?.operation.phase() === 'collecting' ||
    captured?.operation.phase() === 'retryingSubmission'
  const stalled = (captured: SelectedOperation | undefined) =>
    captured?.operation.phase() === 'failed'
  const running = (captured: SelectedOperation | undefined) =>
    captured?.operation.execution().running ?? false
  const backoff = (captured: SelectedOperation | undefined) =>
    captured?.operation.execution().backoffMs ?? 100
  let disposed = false
  let initialised = false
  let failed = false
  let exemptionSnapshot: {
    key?: EvictionReport['key']
    rows: Array<AppDrainExemption>
    version: number
  } = {
    rows: [],
    version: -1,
  }
  let observerFailures = 0
  const tokens = new WeakMap<
    CoverageToken,
    {
      handle: DrainOperationHandle
      proofGeneration: number
      invalid: boolean
      writing: boolean
      settled: boolean
    }
  >()
  const active = (handle: DrainOperationHandle) =>
    !disposed && !retired.has(handle) && activated.has(handle) && operations.has(handle)
  const project = () => {
    if (disposed) return focused
    focused = [...operations.values()]
      .filter(
        (captured) =>
          (waiting(captured) && active(captured.operation.handle)) ||
          (stalled(captured) && [...candidates.values()].includes(captured.operation.handle)),
      )
      .sort((left, right) => right.selectedAt - left.selectedAt)[0]
    return focused
  }
  const pruneSettled = () => {
    for (const id of settled) {
      const [topicID] = JSON.parse(id) as [string]
      if (
        ![...operations.values()].some(
          (captured) =>
            !retired.has(captured.operation.handle) &&
            captured.set.open().some((obligation) => obligation.topicID === topicID),
        )
      )
        settled.delete(id)
    }
  }
  const setWaiting = (captured: SelectedOperation, value: boolean) => {
    if (stalled(captured)) return
    captured.operation.transition(value ? 'collecting' : 'covered')
    if (!value) {
      captured.timer?.cancel()
      captured.timer = undefined
      captured.leases.coverageReady(backoff(captured))
      pruneSettled()
    }
    project()
  }
  const retire = (
    handle: DrainOperationHandle,
    why: DrainRetirement,
    failure?: { error: unknown },
  ) => {
    const captured = operations.get(handle)
    if (
      captured === undefined ||
      (retired.has(handle) && (why === 'failed' || why === 'cancelled'))
    )
      return
    // Source closure cannot revoke a token already owned by a submitted root.
    // Settlement releases that last token and completes retirement.
    if (why === 'cancelled' && closing.has(handle) && (tokenCounts.get(handle) ?? 0) > 0) return
    retired.add(handle)
    tokenCounts.delete(handle)
    captured.timer?.cancel()
    captured.timer = undefined
    captured.leases.close()
    if (failure !== undefined) captured.lastError = failure.error
    if (captured.operation.phase() !== 'failed')
      captured.operation.transition(
        why === 'failed' ? 'failed' : why === 'adopted' ? 'adopted' : 'closed',
        failure,
      )
    captured.fenceRetry = false
    captured.validationRefused = false
    if (why !== 'failed')
      for (const [slot, candidate] of candidates) if (candidate === handle) candidates.delete(slot)
    retainAndRelease(captured)
    for (const listener of [...retireListeners]) listener(handle, why)
    if (why !== 'failed' || ![...candidates.values()].includes(handle)) operations.delete(handle)
    pruneSettled()
    project()
  }
  const cancel = (handle: DrainOperationHandle, failure?: { error: unknown }) =>
    retire(handle, failure === undefined ? 'cancelled' : 'failed', failure)
  const fenceRefused = (
    captured: SelectedOperation,
    failureReason: PendingAppDrain['topics'][number]['reason'],
    error: unknown,
    token: CoverageToken | null = null,
  ) => {
    if (disposed || stalled(captured)) return false
    if (captured.leases.refuse(token) === 'ignored') return false
    reason(captured, failureReason)
    captured.fenceRetry = true
    setWaiting(captured, true)
    captured.lastError = error
    captured.validationRefused = token !== null
    // Host callers may never retry. Coverage still runs and arms the lease backstop.
    void Promise.resolve().then(() => {
      if (
        active(captured.operation.handle) &&
        waiting(captured) &&
        !running(captured) &&
        captured.timer === undefined
      )
        void run(captured)
    })
    return false
  }
  const clock = params.durableClock
  const sameKey = (left: EvictionReport['key'], right: EvictionReport['key']) =>
    left.groupID === right.groupID && left.incarnation === right.incarnation
  const matchingExemptions = (captured: SelectedOperation) =>
    captured.operation.report === undefined
      ? []
      : captured.exemptions.filter(
          (row) =>
            row.transition === captured.operation.report?.transition &&
            sameKey(row.key, captured.operation.report.key),
        )
  const unbounded = (captured: SelectedOperation, topicID: string) =>
    matchingExemptions(captured).some(
      ({ scope }) =>
        (scope.kind === 'source' &&
          captured.operation.report !== undefined &&
          sameKey(scope.key, captured.operation.report.key)) ||
        (scope.kind === 'unbounded' && scope.topicID === topicID),
    )
  const exemptOccurrence = (captured: SelectedOperation, entry: Occurrence) =>
    matchingExemptions(captured).some(({ scope }) => {
      if (scope.kind === 'source')
        return (
          captured.operation.report !== undefined &&
          sameKey(scope.key, captured.operation.report.key)
        )
      if (scope.kind === 'unbounded') return scope.topicID === entry.topicID
      if (scope.kind === 'occurrence')
        return (
          scope.topicID === entry.topicID &&
          scope.position === entry.position &&
          scope.frameID === identifyFrame(entry.topicID, entry.bytes)
        )
      return scope.topics.some(
        (topic) =>
          topic.topicID === entry.topicID &&
          topic.targetHead !== null &&
          (topic.after === null || compareLogPositions(entry.position, topic.after) > 0) &&
          compareLogPositions(entry.position, topic.targetHead) <= 0,
      )
    })
  const unknownExemption = (captured: SelectedOperation) =>
    matchingExemptions(captured).some(
      ({ scope }) =>
        scope.kind === 'source' &&
        captured.operation.report !== undefined &&
        sameKey(scope.key, captured.operation.report.key),
    ) ||
    (captured.set.open().length > 0 &&
      captured.set.open().every((obligation) => unbounded(captured, obligation.topicID)))
  const refreshExemptions = async (captured: SelectedOperation | undefined) => {
    if (captured === undefined) return
    const report = captured.operation.report
    if (report === undefined || crypto.pending === undefined) return
    if (await params.isAdopted?.(report)) {
      if (!operations.has(captured.operation.handle)) return
      const handle = captured.operation.handle
      if (handle !== undefined) retire(handle, 'adopted')
      for (const [other, captured] of operations) {
        const prior = captured.operation.report
        if (
          prior.key.groupID === report.key.groupID &&
          (prior.key.incarnation !== report.key.incarnation ||
            prior.lifecycleGeneration !== report.lifecycleGeneration ||
            prior.fromEpoch === report.fromEpoch ||
            prior.fromEpoch < report.toEpoch)
        )
          retire(other, 'obsolete-source')
      }
      captured.set = createObligationSet(identifyFrame)
      if (focused === captured) focused = undefined
      exemptionSnapshot = { rows: [], version: -1 }
      captured.exemptions = []
      captured.exemptionVersion = -1
      for (const listener of [...listeners]) listener()
      return
    }
    const read = ++captured.exemptionRead
    const before = clock?.current() ?? 0
    const rows = await crypto.pending.exemptions(report.key)
    if (
      disposed ||
      (operations.get(captured.operation.handle) !== captured && focused !== captured) ||
      read !== captured.exemptionRead
    )
      return
    captured.exemptions = rows
    captured.exemptionVersion = before === (clock?.current() ?? 0) ? before : -1
    exemptionSnapshot = { key: { ...report.key }, rows, version: captured.exemptionVersion }
  }
  const settled = new Set<string>()
  const listeners = new Set<() => void>()
  const authorityListeners = new Set<(authority: DrainAuthority | 'cancelled') => void>()
  let authority: DrainAuthority | undefined
  const checkAuthority = () => {
    const next = view.authority()
    if (next === authority) return
    authority = next
    if (next === 'closed')
      for (const [handle, captured] of operations) {
        closing.add(handle)
        captured.timer?.cancel()
        captured.timer = undefined
        captured.leases.coverageReady(0)
        if (captured.operation.phase() !== 'failed') captured.operation.transition('covered')
        retire(handle, 'cancelled')
      }
    for (const listener of [...authorityListeners]) listener(next)
  }
  const health = () => mux.observationHealth() + observerFailures
  const observing = () => mux.observing() && !failed
  // Observed bytes can release capacity even while intake is intentionally paused.
  // This permission never authorizes coverage admission or submission.
  const canStage = () => observing() || (!failed && !holder.budget.available())
  const observationReason = () =>
    holder.budget.available() ? ('observation-lost' as const) : ('fetch-capacity' as const)
  const refreshCoverageHealth = (captured: SelectedOperation, coveredItem?: DrainProgress) => {
    for (const other of operations.values()) {
      if (retired.has(other.operation.handle)) continue
      const id =
        other === captured
          ? [...other.operation.progress].find(([, item]) => item === coveredItem)?.[0]
          : undefined
      other.operation.invalidateProof(health(), id)
    }
  }
  const idOf = (entry: Occurrence) =>
    canonicalStringify([entry.topicID, entry.position, identifyFrame(entry.topicID, entry.bytes)])
  const reason = (
    captured: SelectedOperation,
    value: PendingAppDrain['topics'][number]['reason'],
  ) => {
    for (const item of progress(captured).values()) item.reason = value
  }
  const observeFor = (captured: SelectedOperation, entry: Omit<Occurrence, 'epoch'>) => {
    const { topicID, position, bytes } = entry
    if (!disposed && view.authority() === 'closed') return
    const obligations = captured.set.open().filter((entry) => entry.topicID === topicID)
    if (obligations.length === 0) return
    const occurrence: Occurrence = {
      topicID: topicID,
      position,
      bytes: bytes,
      epoch: null,
    }
    const id = idOf(occurrence)
    if (settled.has(id)) {
      holder.release(topicID, position)
      return
    }
    if (exemptOccurrence(captured, occurrence)) {
      releaseExemptEntry(occurrence)
      return
    }
    // Cancelled predecessor requests can fulfil after this peer and its crypto facade close.
    if (disposed) {
      holder.add({ topicID: topicID, logPosition: position, bytes: bytes })
      return
    }
    try {
      occurrence.epoch = observedEpoch(bytes)
    } catch (error) {
      observerFailures++
      failed = true
      throw error
    }
    const version = captured.set.version()
    captured.set.add(occurrence)
    if (captured.set.version() === version) return
    if (occurrence.epoch === null) observerFailures++
    for (const obligation of obligations) {
      if (occurrence.epoch !== null && !obligation.evicted.includes(occurrence.epoch)) continue
      // Holder ownership can end before staging starts. The obligation keeps its own charge.
      if (!reservation.active()) reservation.open(mux.outstandingAppRequests(), [])
      reservation.state(obligation).retain(occurrence)
      const item = progress(captured).get(obligationKey(obligation))
      if (item !== undefined) {
        if (item.proof.complete) {
          if (item.proof.exempted) item.frontier = item.proof.targetHead
          item.proof.targetHead = null
          item.proof.exempted = false
        }
        item.proof.complete = false
        item.reason = 'fence-retry'
      }
    }
  }
  const observeOccurrence = (entry: Omit<Occurrence, 'epoch'>) => {
    if (disposed) {
      holder.add({ topicID: entry.topicID, logPosition: entry.position, bytes: entry.bytes })
      return
    }
    for (const captured of operations.values()) {
      if (!retired.has(captured.operation.handle)) observeFor(captured, entry)
    }
  }
  const observe = (message: StoredMessage, via: 'push' | 'fetch') => {
    const position = via === 'fetch' ? message.sequenceID : message.logPosition
    if (position != null)
      observeOccurrence({ topicID: message.topicID, position, bytes: message.payload })
  }
  const inherited = (entry: { topicID: string; logPosition: string; bytes: Uint8Array }) => {
    if (
      settled.has(
        idOf({
          topicID: entry.topicID,
          position: entry.logPosition,
          bytes: entry.bytes,
          epoch: null,
        }),
      )
    ) {
      holder.release(entry.topicID, entry.logPosition)
      return
    }
    try {
      observeOccurrence({ topicID: entry.topicID, position: entry.logPosition, bytes: entry.bytes })
    } catch {
      failed = true
    }
  }
  const stopObserving = mux.observeIngress(observe)
  const subscription = holder.subscribe(inherited)
  const resnapshot = (captured: SelectedOperation | undefined) => {
    if (captured === undefined) return
    if (captured.operation.report === undefined) return
    const heldFrames = lane.heldFrames()
    captured.set.seed({
      obligations: enumerateObligations({
        report: captured.operation.report,
        relevantProtocols: params.relevantProtocols,
        segments: view.segments(),
        heldFrames,
      }),
      heldFrames: [],
      openOnce: [],
      unmatchedPending: [],
      frameEpoch: observedEpoch,
    })
    for (const obligation of captured.set.open()) {
      const key = obligationKey(obligation)
      if (!progress(captured).has(key))
        progress(captured).set(key, {
          prefixUnknown: false,
          frontier: null,
          proof: {
            generation: captured?.operation.proofGeneration() ?? 0,
            health: health(),
            complete: false,
            exempted: false,
            targetHead: null,
          },
          reason: 'fetch-failed',
        })
    }
    for (const frame of heldFrames)
      inherited({ topicID: frame.topicID, logPosition: frame.position, bytes: frame.bytes })
    for (const entry of params.openOnce?.entries() ?? []) inherited(entry)
    for (const entry of holder.entries()) inherited(entry)
    for (const entry of mux.unmatchedPending()) {
      try {
        observe(entry, 'push')
      } catch {
        failed = true
        if (entry.logPosition != null)
          holder.add({
            topicID: entry.topicID,
            logPosition: entry.logPosition,
            bytes: entry.payload,
          })
      }
    }
  }
  const release = (captured: SelectedOperation) => {
    for (const obligation of captured.set.open()) reservation.releaseObligation(obligation)
    closeReservation()
  }
  const retainAndRelease = (captured: SelectedOperation) => {
    for (const obligation of captured.set.open())
      for (const entry of reservation.state(obligation).retained())
        holder.add({ topicID: entry.topicID, logPosition: entry.position, bytes: entry.bytes })
    release(captured)
  }
  const findOperation = (report: EvictionReport) =>
    [...operations.values()].find(({ operation }) => {
      const prior = operation.report
      return (
        !retired.has(operation.handle) &&
        prior.transition === report.transition &&
        prior.lifecycleGeneration === report.lifecycleGeneration &&
        sameKey(prior.key, report.key)
      )
    })?.operation.handle
  const operationFor = (report: EvictionReport): DrainOperationHandle => {
    if (disposed) throw new AppDrainCoordinatorDisposedError()
    const previous = [...operations.values()].find(({ operation }) => {
      const prior = operation.report
      return (
        prior.transition === report.transition &&
        prior.lifecycleGeneration === report.lifecycleGeneration &&
        sameKey(prior.key, report.key) &&
        (!retired.has(operation.handle) || operation.phase() === 'failed')
      )
    })
    if (previous !== undefined) {
      const prior = previous.operation.report
      if (
        prior.path !== report.path ||
        prior.fromEpoch !== report.fromEpoch ||
        prior.toEpoch !== report.toEpoch ||
        prior.removal !== report.removal ||
        canonicalStringify(prior.evicted) !== canonicalStringify(report.evicted)
      )
        throw new TypeError('Contradictory app drain report for active selection')
      return previous.operation.handle
    }
    const operation = createDrainOperation({
      handle: {
        selection: {
          key: report.key,
          lifecycleGeneration: report.lifecycleGeneration,
          transition: report.transition,
        },
        generation: ++generation,
      },
      report,
      now: params.now,
      run: execute,
      wake: () => {
        if (active(operation.handle)) arm(operations.get(operation.handle))
      },
    })
    const leases = createOperationLeases({
      handle: operation.handle,
      hold: params.holdCheckpoints ?? (() => () => {}),
      active,
    })
    operations.set(operation.handle, {
      operation,
      set: createObligationSet(identifyFrame),
      exemptions:
        exemptionSnapshot.key !== undefined && sameKey(exemptionSnapshot.key, report.key)
          ? exemptionSnapshot.rows
          : [],
      exemptionVersion:
        exemptionSnapshot.key !== undefined && sameKey(exemptionSnapshot.key, report.key)
          ? exemptionSnapshot.version
          : -1,
      exemptionRead: 0,
      leases,
      selectedAt: 0,
      fenceRetry: false,
      validationRefused: false,
    })
    operation.transition('covered')
    return operation.handle
  }
  const focus = (handle: DrainOperationHandle) => {
    const captured = operations.get(handle)
    if (
      disposed ||
      captured === undefined ||
      (retired.has(handle) && captured.operation.phase() !== 'failed') ||
      focused === captured
    )
      return
    captured.selectedAt = ++selectionOrder
    focused = captured
    resnapshot(captured)
  }

  const selectCandidate = (slot: DrainCandidateSlot, report: EvictionReport) => {
    const handle = operationFor(report)
    if (disposed || retired.has(handle)) return handle
    for (const [other, captured] of operations) {
      const prior = captured.operation.report
      if (
        other !== handle &&
        prior.key.groupID === report.key.groupID &&
        (prior.key.incarnation !== report.key.incarnation ||
          prior.lifecycleGeneration !== report.lifecycleGeneration)
      )
        retire(other, 'obsolete-source')
    }
    const previous = candidates.get(slot)
    if (previous !== undefined && previous !== handle) retire(previous, 'replaced')
    candidates.set(slot, handle)
    activated.add(handle)
    // Orphaned reservations may predate this coordinator. Keep every live operation's debt.
    for (const { key } of holder.budget.obligations()) {
      const [groupID, incarnation, lifecycleGeneration, transition] = JSON.parse(key) as [
        string,
        number,
        number,
        string,
      ]
      if (groupID !== report.key.groupID || incarnation !== report.key.incarnation) continue
      if (
        [...operations.values()].some(
          ({ operation }) =>
            operation.report.key.groupID === groupID &&
            operation.report.key.incarnation === incarnation &&
            operation.report.lifecycleGeneration === lifecycleGeneration &&
            operation.report.transition === transition,
        )
      )
        continue
      const state = holder.budget.obligations().find((entry) => entry.key === key)?.state
      for (const entry of state?.retained() ?? []) holder.add(entry)
      holder.budget.releaseObligation(key)
    }
    focus(handle)
    return handle
  }
  const releaseExemptEntry = (entry: Occurrence) => {
    // A newly registered operation may not have seeded its inventory yet.
    const needed = [...operations.values()].some(
      (captured) =>
        (!retired.has(captured.operation.handle) ||
          (stalled(captured) && [...candidates.values()].includes(captured.operation.handle))) &&
        !exemptOccurrence(captured, entry) &&
        [
          ...captured.set.open(),
          ...enumerateObligations({
            report: captured.operation.report,
            relevantProtocols: params.relevantProtocols,
            segments: view.segments(),
            heldFrames: lane.heldFrames(),
          }),
        ].some(
          (obligation) =>
            obligation.topicID === entry.topicID &&
            (entry.epoch === null || obligation.evicted.includes(entry.epoch)),
        ),
    )
    if (!needed) holder.release(entry.topicID, entry.position)
  }
  const applyExemptions = (captured: SelectedOperation | undefined) => {
    if (captured === undefined) return
    // Failed observers may leave bytes in the holder without an indexed occurrence.
    for (const entry of holder.entries()) {
      const occurrence = {
        topicID: entry.topicID,
        position: entry.logPosition,
        bytes: entry.bytes,
        epoch: null,
      }
      if (exemptOccurrence(captured, occurrence)) releaseExemptEntry(occurrence)
    }
    for (const obligation of captured.set.open()) {
      for (const [id, entry] of obligation.occurrences) {
        if (!exemptOccurrence(captured, entry)) continue
        obligation.occurrences.delete(id)
        reservation.state(obligation).settle(entry)
        releaseExemptEntry(entry)
      }
      const item = progress(captured).get(obligationKey(obligation))
      if (item === undefined) continue
      if (item.proof.exempted) {
        item.proof.complete = false
        item.proof.exempted = false
      }
      const finite = matchingExemptions(captured).some(
        ({ scope }) =>
          scope.kind === 'topics' &&
          scope.topics.some(
            (topic) =>
              topic.topicID === obligation.topicID &&
              topic.protocol === obligation.protocol &&
              topic.targetHead !== null &&
              item.proof.targetHead !== null &&
              topic.targetHead >= item.proof.targetHead &&
              (topic.after === null || (item.frontier !== null && topic.after <= item.frontier)),
          ),
      )
      if (
        unbounded(captured, obligation.topicID) ||
        (finite && obligation.occurrences.size === 0)
      ) {
        item.proof.complete = true
        item.proof.exempted = true
        reservation.releaseObligation(obligation)
      }
    }
  }
  const unreadableExtent = (obligation: ReturnType<SelectedOperation['set']['open']>[number]) => {
    const frozen = params.frozenEpoch?.()
    return (
      frozen !== undefined &&
      [...obligation.occurrences.values()].some((occurrence) => {
        const epoch = crypto.frameEpoch(occurrence.bytes)
        return epoch !== null && epoch > frozen
      })
    )
  }
  const covered = (captured: SelectedOperation) =>
    [...progress(captured).values()].every((item) => item.proof.complete)
  const settleExemptions = (captured: SelectedOperation) => {
    applyExemptions(captured)
    if (!covered(captured)) return
    setWaiting(captured, false)
    closeReservation()
    for (const listener of [...listeners]) listener()
  }
  const arm = (captured: SelectedOperation | undefined) => {
    if (
      captured === undefined ||
      !active(captured.operation.handle) ||
      !initialised ||
      !waiting(captured) ||
      running(captured)
    )
      return
    const due = captured.operation.execution().nextRetryAt
    if (due === null) return
    captured.timer?.cancel()
    const timer = ScheduledTimeout.in(Math.max(0, due - params.now()))
    captured.timer = timer
    onAbort(timer.signal, () => {
      if (!active(captured.operation.handle) || captured.timer !== timer) return
      captured.timer = undefined
      void run(captured)
    })
  }
  const ready: Array<SelectedOperation> = []
  const queued = new Set<DrainOperationHandle>()
  let draining = false
  const run = async (captured: SelectedOperation | undefined) => {
    if (
      disposed ||
      captured === undefined ||
      !active(captured.operation.handle) ||
      !waiting(captured) ||
      !initialised
    )
      return
    if (!queued.has(captured.operation.handle)) {
      queued.add(captured.operation.handle)
      ready.push(captured)
    }
    if (draining) return
    draining = true
    try {
      // Turns serialize host I/O; a pending host call holds the queue.
      while (ready.length > 0 && !disposed) {
        const next = ready.shift()
        if (next === undefined) break
        queued.delete(next.operation.handle)
        checkAuthority()
        if (active(next.operation.handle)) await next.operation.runTurn()
      }
    } finally {
      draining = false
    }
  }
  const execute = async (handle: DrainOperationHandle) => {
    const captured = operations.get(handle)
    if (captured === undefined || !active(handle)) return
    const revision = captured.operation.traversalRevision()
    let proofGeneration = captured.operation.proofGeneration()
    const currentTurn = () =>
      active(handle) &&
      revision === captured.operation.traversalRevision() &&
      proofGeneration === captured.operation.proofGeneration()
    let madeProgress = false
    try {
      if (view.authority() === 'closed') {
        release(captured)
        setWaiting(captured, false)
        return
      }
      if (view.authority() === 'held') {
        reason(captured, 'held')
        return
      }
      // A fence refusal remains visible for one backoff even with complete frame coverage.
      if (captured.fenceRetry) {
        captured.fenceRetry = false
        return
      }
      resnapshot(captured)
      refreshCoverageHealth(captured)
      proofGeneration = captured.operation.proofGeneration()
      if (!canStage() && !unknownExemption(captured)) {
        void refreshExemptions(captured).catch((error: unknown) => {
          captured.lastError = error
        })
        reason(captured, observationReason())
        return
      }
      if (
        (!covered(captured) || matchingExemptions(captured).length > 0) &&
        captured.exemptionVersion !== (clock?.current() ?? 0)
      )
        await refreshExemptions(captured)
      if (disposed || !currentTurn()) return
      applyExemptions(captured)
      if (
        unknownExemption(captured) ||
        (matchingExemptions(captured).length > 0 &&
          covered(captured) &&
          view.authority() !== 'unreadable')
      ) {
        settleExemptions(captured)
        return
      }
      if (!canStage()) {
        reason(captured, observationReason())
        return
      }
      if (!reservation.active()) reservation.open(mux.outstandingAppRequests(), [])
      for (const obligation of captured.set.open()) {
        const item = progress(captured).get(obligationKey(obligation))
        if (item === undefined || item.proof.complete) continue
        if (view.authority() === 'closed') return
        if (view.authority() === 'held') {
          reason(captured, 'held')
          return
        }
        // A null cursor keeps prefix-unknown visible but does not prevent staging known bytes.
        if (item.frontier === null) {
          const frontier = await view.frontier(obligation)
          if (!currentTurn()) return
          captured.operation.advanceFrontier(obligationKey(obligation), frontier)
        }
        if (!currentTurn()) return
        reservation.state(obligation).prefixUnknown ||= item.prefixUnknown
        const frontier = item.frontier
        const result = await runDrainAttempt({
          obligation,
          frontier: item.frontier,
          reservation,
          deadlineMs: APP_PULL_DEADLINE_MS,
          budget: { pages: 4 },
          fetch: async (after, limit, signal, drainTicket) => {
            if (!currentTurn() || view.authority() === 'closed' || view.authority() === 'held')
              throw new Error('Drain source held')
            mux.retainTopic(obligation.topicID)
            const page = await mux.fetchTopic({
              topicID: obligation.topicID,
              ...(after === null ? {} : { after }),
              limit,
              signal,
              drainTicket,
            })
            if (!currentTurn()) throw new AppDrainSupersededError()
            if (item.proof.targetHead === null) item.proof.targetHead = page.head
            return page
          },
          classify: (message) => {
            if (disposed || !currentTurn() || view.authority() === 'closed') return 'skip'
            const epoch = observedEpoch(message.payload)
            return epoch === null
              ? 'invalid'
              : obligation.evicted.includes(epoch)
                ? { kind: 'evicted', epoch }
                : 'skip'
          },
          stageAllowed: () => view.authority() !== 'unreadable',
          stage: async (occurrence) => {
            if (
              disposed ||
              !currentTurn() ||
              !canStage() ||
              view.authority() === 'closed' ||
              view.authority() === 'held'
            )
              throw new Error('Drain source held')
            if (view.authority() === 'unreadable') throw new Error('Drain source unreadable')
            const result = await view.stage(obligation, occurrence)
            // Submitted staging is group-wide and durable, even after this turn is interrupted.
            if (currentTurn()) madeProgress = true
            settled.add(idOf(occurrence))
            pruneSettled()
            holder.release(occurrence.topicID, occurrence.position)
            return result
          },
        })
        if (disposed || !currentTurn() || view.authority() === 'closed') return
        if (!observing()) {
          refreshCoverageHealth(captured)
          proofGeneration = captured.operation.proofGeneration()
          reason(captured, observationReason())
          return
        }
        if (view.authority() === 'held') {
          reason(captured, 'held')
          return
        }
        // Rebuild other obligations' head coverage after a mid-traversal pause.
        // Their already traversed prefixes remain valid.
        refreshCoverageHealth(captured, item)
        proofGeneration = captured.operation.proofGeneration()
        item.prefixUnknown ||= result.prefixUnknown
        if ('frontier' in result) {
          captured.operation.advanceFrontier(obligationKey(obligation), result.frontier)
          madeProgress ||= result.frontier !== frontier
        }
        if (view.authority() === 'unreadable' || unreadableExtent(obligation))
          item.reason = 'source-unreadable'
        else if (result.kind === 'settled') {
          item.proof.complete = true
          reservation.releaseObligation(obligation)
        } else if (result.kind === 'prefix-unknown') {
          item.proof.complete = true
          item.reason = 'prefix-unknown'
          reservation.releaseObligation(obligation)
        } else item.reason = result.reason === 'busy' ? 'fetch-capacity' : result.reason
      }
      if (view.authority() === 'unreadable' && captured.set.open().length > 0) {
        reason(captured, 'source-unreadable')
        return
      }
      if (params.unreadableSource?.()) {
        captured.lastError = new AppDrainSourceUnreadableError()
        reason(captured, 'source-unreadable')
        return
      }
      if (covered(captured)) {
        captured.fenceRetry = false
        if (madeProgress) captured.operation.retryNow()
        setWaiting(captured, false)
        closeReservation()
        for (const listener of [...listeners]) listener()
      }
    } catch (error) {
      if (!currentTurn()) return
      captured.lastError = error
      reason(captured, 'fetch-failed')
    } finally {
      if (currentTurn()) {
        checkAuthority()
        const pending = [...progress(captured).values()].filter((item) => !item.proof.complete)
        if (madeProgress && pending.length > 0 && pending.every((item) => item.reason === 'budget'))
          captured.operation.retryNow()
      }
    }
  }
  const admitSelected = (
    captured: SelectedOperation,
    report: EvictionReport,
  ): CoverageToken | null => {
    if (disposed) return null
    if (stalled(captured)) return null
    resnapshot(captured)
    refreshCoverageHealth(captured)
    applyExemptions(captured)
    if (
      captured.exemptionVersion !== (clock?.current() ?? 0) &&
      matchingExemptions(captured).length > 0
    )
      return null
    const exemption =
      captured.exemptionVersion === (clock?.current() ?? 0) && unknownExemption(captured)
    if (!exemption && !observing()) {
      reason(captured, observationReason())
      return null
    }
    if (
      !exemption &&
      (params.unreadableSource?.() ||
        (view.authority() === 'unreadable' && captured.set.open().length > 0))
    ) {
      captured.lastError = new AppDrainSourceUnreadableError()
      reason(captured, 'source-unreadable')
      return null
    }
    if (view.authority() === 'held') {
      reason(captured, 'held')
      return null
    }
    if (view.authority() === 'closed' || (!exemption && !covered(captured))) return null
    const token: CoverageToken = {
      basis: exemption ? 'exemption' : 'coverage',
      transition: report.transition,
      key: { ...report.key },
      lifecycleGeneration: report.lifecycleGeneration,
      version: captured.set.version(),
      observationHealth: health(),
      durable: { writeVersion: clock?.current() ?? 0, retainedIngress: holder.version() },
    }
    const lease = captured.leases.acquireToken(token)
    captured.validationRefused = lease.refused
    tokenCounts.set(
      captured.operation.handle,
      (tokenCounts.get(captured.operation.handle) ?? 0) + 1,
    )
    tokens.set(token, {
      handle: captured.operation.handle,
      proofGeneration: captured.operation.proofGeneration(),
      invalid: false,
      writing: false,
      settled: false,
    })
    return token
  }
  const admitOperation = (captured: SelectedOperation, report: EvictionReport) => {
    const token = admitSelected(captured, report)
    // A refused candidate already holds work, even before its caller yields a turn.
    if (token === null) setWaiting(captured, true)
    return token
  }
  const context: AdmissionContext = {
    admit: (report) => {
      if (disposed) return null
      const handle = selectCandidate('control', report)
      if (!active(handle)) return null
      const captured = operations.get(handle)
      return captured === undefined ? null : admitOperation(captured, report)
    },
    advanceExpected: (token, tx) => {
      const state = tokens.get(token)
      if (state === undefined || !active(state.handle)) return
      try {
        const start = tx.startWriteVersion(token.key.groupID)
        if (state.writing || !tx.isRoot() || start !== token.durable.writeVersion)
          state.invalid = true
        state.writing = true
        let stop = () => {}
        const observe = () => {
          if (!active(state.handle)) {
            state.invalid = true
            stop()
            return
          }
          const outcome = tx.writeOutcome(token.key.groupID)
          if (outcome.kind === 'pending') return
          state.writing = false
          if (outcome.kind !== 'committed') state.invalid = true
          else if (!state.invalid && outcome.writeVersion >= start) {
            token.durable.writeVersion = outcome.writeVersion
          } else state.invalid = true
          stop()
        }
        stop = tx.onWriteOutcome(observe)
        observe()
      } catch {
        state.invalid = true
        state.writing = false
      }
    },
    settled: (token) => {
      const state = tokens.get(token)
      if (state !== undefined && !state.settled) {
        state.settled = true
        state.invalid = true
        if (active(state.handle)) operations.get(state.handle)?.leases.settleToken(token)
        tokenCounts.set(state.handle, Math.max(0, (tokenCounts.get(state.handle) ?? 0) - 1))
        if (closing.has(state.handle)) retire(state.handle, 'cancelled')
      }
    },
    validate: (token: CoverageToken, submit) => {
      const state = tokens.get(token)
      const captured = state === undefined ? undefined : operations.get(state.handle)
      if (
        state === undefined ||
        !active(state.handle) ||
        captured === undefined ||
        captured.leases.tokenState(token) === null
      )
        return false
      const report = captured.operation.report
      if (
        token.transition !== state.handle.selection.transition ||
        !sameKey(token.key, state.handle.selection.key) ||
        token.lifecycleGeneration !== state.handle.selection.lifecycleGeneration ||
        state.proofGeneration !== captured.operation.proofGeneration()
      )
        return false
      if (
        state.invalid ||
        state.writing ||
        (clock !== undefined &&
          token.durable.writeVersion !== submit.startVersion(token.key.groupID))
      )
        return fenceRefused(captured, 'fence-retry', new Error('durable-changed'), token)
      if (token.basis === 'exemption') {
        if (captured.exemptionVersion !== (clock?.current() ?? 0) || !unknownExemption(captured))
          return false
      }
      if (token.basis !== 'exemption' && (!observing() || token.observationHealth !== health())) {
        return fenceRefused(
          captured,
          observationReason(),
          new Error('App drain observation lost'),
          token,
        )
      }
      if (token.durable.retainedIngress !== holder.version()) {
        return fenceRefused(
          captured,
          'fence-retry',
          new Error('App drain fence invalidated by durable ingress change'),
          token,
        )
      }
      if (token.basis !== 'exemption' && token.version !== captured.set.version()) {
        return fenceRefused(
          captured,
          'fence-retry',
          new Error('App drain fence invalidated by occurrence change'),
          token,
        )
      }
      return (
        (token.basis === 'coverage' || token.basis === 'exemption') &&
        token.transition === report.transition &&
        token.key.groupID === report.key.groupID &&
        token.key.incarnation === report.key.incarnation &&
        token.lifecycleGeneration === report.lifecycleGeneration
      )
    },
  }
  let budgetAvailable = holder.budget.available()
  let budgetBytes = holder.budget.bytes()
  let unsettledRequests = mux.outstandingAppRequests().length
  const unsubscribeBudget = holder.budget.subscribe(() => {
    const wasAvailable = budgetAvailable
    budgetAvailable = holder.budget.available()
    const previous = budgetBytes
    const previousRequests = unsettledRequests
    unsettledRequests = mux.outstandingAppRequests().length
    budgetBytes = holder.budget.bytes()
    const released = budgetBytes < previous
    const requestsSettled = unsettledRequests < previousRequests
    const capacityResumed = !wasAvailable && budgetAvailable
    // The mux clears its observation pause in this notification, in either subscriber order.
    void Promise.resolve().then(() => {
      for (const captured of operations.values()) {
        const observationResumed = capacityResumed && observing()
        if (
          disposed ||
          !waiting(captured) ||
          !released ||
          !holder.budget.available() ||
          (!observationResumed &&
            ![...progress(captured).values()].some(
              (item) =>
                !item.proof.complete &&
                (item.reason === 'fetch-capacity' ||
                  (item.reason === 'observation-lost' && observing())),
            ))
        )
          continue
        if (running(captured)) {
          if (observationResumed || requestsSettled) captured.operation.retryNow()
          continue
        }
        captured.operation.retryNow()
      }
    })
  })
  void params.initialised.then(
    () => {
      initialised = true
      for (const entry of subscription.entries) inherited(entry)
      for (const captured of operations.values()) if (waiting(captured)) void run(captured)
    },
    () => {},
  )
  const assertHandle = (handle: DrainOperationHandle) => {
    const captured = operations.get(handle)
    // Failure retains its slot owner for explicit host recovery, never for retries.
    const retainedFailure =
      !disposed &&
      [...candidates.values()].includes(handle) &&
      captured?.operation.phase() === 'failed'
    if (captured === undefined || (!active(handle) && !retainedFailure))
      throw new AppDrainSupersededError()
    captured.operation.assertActive(handle)
    return captured
  }
  const writeDecision = async (
    captured: SelectedOperation,
    exemption: AppDrainExemption,
    drop?: { frameID: string; topicID: string; position: string },
  ) => {
    const handle = captured.operation.handle
    assertHandle(handle)
    if (captured.operation.decisionCommitted(exemption.id) || crypto.pending === undefined) return
    const adopted = await params.isAdopted?.(captured.operation.report)
    assertHandle(handle)
    if (adopted) throw new TypeError('App drain transition is already adopted')
    await crypto.pending.abandon({ exemption, ...(drop === undefined ? {} : { drop }) })
    // The submitted decision belongs to A even when B replaces it during the write.
    captured.operation.commitDecision(exemption.id)
    if (exemption.scope.kind !== 'occurrence') captured.operation.interruptTraversal()
    params.onAbandoned?.({ id: exemption.id, exemption })
    assertHandle(handle)
    await refreshExemptions(captured)
    assertHandle(handle)
  }
  const performGiveUp = async (
    handle: DrainOperationHandle,
    decisions: ReadonlyArray<AppDrainExemption>,
    cause: AppDrainExemption['cause'],
  ) => {
    const captured = assertHandle(handle)
    for (const decision of decisions) {
      assertHandle(handle)
      await writeDecision(captured, decision)
    }
    assertHandle(handle)
    settleExemptions(captured)
    // Capture the handle, never the ambient selection, for final cancellation.
    if (cause === 'skip') captured.leases.coverageReady(0)
    else cancel(handle)
  }
  const giveUpOperation: DrainCoordinator['giveUpOperation'] = (handle, scopes, cause) => {
    const captured = assertHandle(handle)
    const key = canonicalStringify(['scopes', cause, scopes.map(canonicalStringify).sort()])
    const decisions = captured.operation.giveUpDecisions(key, () => scopes, cause)
    return captured.operation.enqueueGiveUp(async () => {
      assertHandle(handle)
      await performGiveUp(handle, decisions, cause)
      captured.operation.finishGiveUp(key)
    })
  }
  return {
    refreshExemptions: async () => {
      if (disposed) return
      const handles = [...new Set(candidates.values())]
      if (
        handles.length === 0 &&
        exemptionSnapshot.key !== undefined &&
        crypto.pending !== undefined
      ) {
        const key = exemptionSnapshot.key
        const before = clock?.current() ?? 0
        const rows = await crypto.pending.exemptions(key)
        if (!disposed)
          exemptionSnapshot = {
            key,
            rows,
            version: before === (clock?.current() ?? 0) ? before : -1,
          }
      }
      for (const handle of handles) {
        const captured = operations.get(handle)
        if (captured !== undefined) await refreshExemptions(captured)
      }
    },
    giveUpOperation,
    giveUp: (cause, options = {}, selectedHandle = undefined) => {
      const handle = selectedHandle ?? project()?.operation.handle
      const requested = {
        ...options,
        ...(options.topics === undefined ? {} : { topics: [...options.topics] }),
      }
      if (handle === undefined) {
        return requested.topics?.length
          ? Promise.reject(new TypeError('Unknown or stale app drain topic'))
          : Promise.resolve()
      }
      const captured = assertHandle(handle)
      return captured.operation.enqueueGiveUp(async () => {
        assertHandle(handle)
        await refreshExemptions(captured)
        // Adoption settles a selected operation without creating a decision.
        if (captured.operation.phase() === 'adopted') return
        assertHandle(handle)
        resnapshot(captured)
        applyExemptions(captured)
        const key = canonicalStringify([
          'request',
          cause,
          requested.unknownExtent === true,
          requested.topics === undefined ? null : [...new Set(requested.topics)].sort(),
        ])
        const decisions = captured.operation.giveUpDecisions(
          key,
          () => {
            const open = captured.set
              .open()
              .filter(
                (obligation) =>
                  params.unreadableSource?.() ||
                  !captured.operation.progress.get(obligationKey(obligation))?.proof.complete,
              )
            if (
              requested.topics?.some(
                (topic) =>
                  !captured.set
                    .open()
                    .some(
                      (obligation) =>
                        obligation.topicID === topic &&
                        (open.includes(obligation) ||
                          captured.operation.progress.get(obligationKey(obligation))?.proof
                            .exempted),
                    ),
              )
            )
              throw new TypeError('Unknown or stale app drain topic')
            const targeted = open.filter(
              (obligation) =>
                requested.topics === undefined || requested.topics.includes(obligation.topicID),
            )
            if (targeted.length === 0) {
              if (params.unreadableSource?.() && requested.topics === undefined) {
                if (!requested.unknownExtent) throw new AppDrainUnknownExtentError()
                return [{ kind: 'source', key: { ...captured.operation.report.key } }]
              }
              return []
            }
            if (
              !requested.unknownExtent &&
              (!observing() ||
                params.unreadableSource?.() ||
                targeted.some(
                  (obligation) =>
                    unreadableExtent(obligation) ||
                    captured.operation.progress.get(obligationKey(obligation))?.proof.targetHead ==
                      null,
                ))
            )
              throw new AppDrainUnknownExtentError()
            if (cause !== 'skip' || (requested.unknownExtent && targeted.length === open.length))
              return [{ kind: 'source', key: { ...captured.operation.report.key } }]
            if (requested.unknownExtent)
              return targeted.map((obligation) => ({
                kind: 'unbounded',
                topicID: obligation.topicID,
                after: captured.operation.progress.get(obligationKey(obligation))?.frontier ?? null,
              }))
            return [
              {
                kind: 'topics',
                topics: targeted.map((obligation) => ({
                  protocol: obligation.protocol,
                  topicID: obligation.topicID,
                  after:
                    captured.operation.progress.get(obligationKey(obligation))?.frontier ?? null,
                  targetHead:
                    captured.operation.progress.get(obligationKey(obligation))?.proof.targetHead ??
                    null,
                })),
              },
            ]
          },
          cause,
        )
        await performGiveUp(handle, decisions, cause)
        captured.operation.finishGiveUp(key)
      })
    },
    drop: async (frame) => {
      const captured = project()
      const handle = captured?.operation.handle
      await refreshExemptions(captured)
      resnapshot(captured)
      applyExemptions(captured)
      const obligated = captured?.set
        .open()
        .some(
          (obligation) =>
            obligation.topicID === frame.topicID &&
            !progress(captured).get(obligationKey(obligation))?.proof.complete,
        )
      if (!obligated) {
        if (params.key === undefined || crypto.pending === undefined) return
        const id = globalThis.crypto.randomUUID()
        const notice = {
          id,
          exemption: {
            id,
            key: { ...params.key },
            transition: null,
            scope: { kind: 'occurrence' as const, ...frame },
            cause: 'drop-frame' as const,
            at: params.now(),
          },
        }
        await crypto.pending.abandon({ notice, drop: frame })
        params.onAbandoned?.(notice)
        return
      }
      if (handle === undefined) return
      assertHandle(handle)
      if (captured === undefined) return
      await captured.operation.enqueueGiveUp(async () => {
        assertHandle(handle)
        const decisions = captured.operation.giveUpDecisions(
          canonicalStringify(['drop', frame]),
          () => [{ kind: 'occurrence', ...frame }],
          'drop-frame',
        )
        for (const decision of decisions) await writeDecision(captured, decision, frame)
        assertHandle(handle)
        applyExemptions(captured)
      })
    },
    context: () => context,
    operation: operationFor,
    findOperation,
    reportFor: (handle) => operations.get(handle)?.operation.report,
    handles: () => [...operations.keys()],
    selectCandidate,
    candidate: (slot) => candidates.get(slot),
    focus,
    retire,
    cancel,
    captureCancellation: (handle) => () => cancel(handle),
    onRetired: (listener) => {
      retireListeners.add(listener)
      return () => {
        retireListeners.delete(listener)
      }
    },
    contextFor: (handle) => {
      let scoped = contexts.get(handle)
      if (scoped !== undefined) return scoped
      scoped = {
        ...context,
        admit: (report) => {
          if (!active(handle)) return null
          if (findOperation(report) !== handle) throw new AppDrainSupersededError()
          const captured = operations.get(handle)
          return captured === undefined ? null : admitOperation(captured, report)
        },
      }
      contexts.set(handle, scoped)
      return scoped
    },
    yielded: (handle) => {
      const captured = operations.get(handle)
      if (captured === undefined || !active(handle)) return
      setWaiting(captured, true)
      if (running(captured)) captured.operation.requestRetry(0)
      if (captured.timer === undefined) void run(captured)
    },
    retrySubmission: (handle, error) => {
      const captured = operations.get(handle)
      if (captured === undefined || !active(handle) || stalled(captured)) return
      if (!captured.validationRefused) fenceRefused(captured, 'fence-retry', error)
      captured.validationRefused = false
      captured.lastError = error
      captured.operation.requestRetry(backoff(captured))
    },
    retryNow: () => {
      if (disposed) return
      checkAuthority()
      for (const captured of operations.values()) {
        if (!active(captured.operation.handle) || !waiting(captured)) continue
        captured.timer?.cancel()
        captured.timer = undefined
        captured.fenceRetry = false
        captured.operation.retryNow()
        void run(captured)
      }
    },
    detail: () => {
      const captured = project()
      if (captured === undefined) return null
      const detail = disposed ? (captured.closedDetail ?? null) : captured.operation.detail()
      if (detail === null) return null
      return {
        ...detail,
        key: { ...detail.key },
        evicted: [...detail.evicted],
        lastError: captured.lastError,
        topics: detail.topics.map((topic) => ({
          ...topic,
          reason: !observing() ? observationReason() : topic.reason,
        })),
      }
    },
    onSettled: (listener) => {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    onAuthorityChanged: (listener) => {
      authorityListeners.add(listener)
      return () => {
        authorityListeners.delete(listener)
      }
    },
    dispose: () => {
      if (disposed) return
      const closedFocus = project()
      for (const [handle, captured] of operations) {
        const detail = captured.operation.detail()
        if (detail !== null) captured.closedDetail = { ...detail, nextRetryAt: null }
        retire(handle, 'disposed')
      }
      disposed = true
      focused = closedFocus
      operations.clear()
      retireListeners.clear()
      for (const listener of [...authorityListeners]) listener('cancelled')
      authorityListeners.clear()
      ready.length = 0
      queued.clear()
      settled.clear()
      subscription.unsubscribe()
      unsubscribeBudget()
      reservation.close()
      listeners.clear()
      const requests = mux.outstandingAppRequests()
      if (requests.length === 0) stopObserving()
      else void Promise.allSettled(requests.map((request) => request.settled)).then(stopObserving)
    },
  }
}
