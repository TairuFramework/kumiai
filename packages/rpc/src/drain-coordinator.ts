import type { StoredMessage } from '@kumiai/hub-protocol'
import { onAbort, ScheduledTimeout } from '@sozai/async'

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
  type DrainOperation,
  type DrainOperationHandle,
  type DrainProgress,
} from './drain-operation.js'
import { createOperationLeases, type OperationLeases } from './drain-operation-leases.js'
import { createDrainReservation } from './drain-reservation.js'
import { runDrainAttempt } from './drain-traversal.js'
import type { DurableClock } from './durable-clock.js'
import type { HubMux } from './hub-mux.js'
import { APP_DRAIN_FRAME_BYTES, APP_DRAIN_SOFT_BUDGET_BYTES } from './intake-budget.js'
import type { OpenOnceInventory } from './open-once.js'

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
export type DrainCoordinator = {
  refreshExemptions(): Promise<void>
  giveUp(cause: AppDrainExemption['cause'], options?: AppDrainSkipParams): Promise<void>
  drop(frame: { frameID: string; topicID: string; position: string }): Promise<void>
  context(): AdmissionContext
  yielded(report: EvictionReport): void
  retrySubmission(report: EvictionReport, error: unknown): void
  cancelRetry(transition?: string, keepDetail?: boolean): void
  retryNow(): void
  detail(): PendingAppDrain | null
  onSettled(listener: () => void): () => void
  onAuthorityChanged(listener: (authority: DrainAuthority | 'cancelled') => void): () => void
  dispose(): void
}

type SelectedOperation = {
  operation: DrainOperation
  leases: OperationLeases
  timer?: ScheduledTimeout
  lastError?: unknown
  closedDetail?: PendingAppDrain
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
  onDeselected?: (report: EvictionReport) => void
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
  const identifyFrame = holder.budget.identifyFrame
  let set = createObligationSet(identifyFrame)
  let owner: SelectedOperation | undefined
  let generation = 0
  const selected = {
    get report() {
      return owner?.operation.report
    },
  }
  const emptyProgress = new Map<string, DrainProgress>()
  const progress = () => owner?.operation.progress ?? emptyProgress
  const waiting = () =>
    owner?.operation.phase() === 'collecting' || owner?.operation.phase() === 'retryingSubmission'
  const stalled = () => owner?.operation.phase() === 'failed'
  const running = () => owner?.operation.execution().running ?? false
  const backoff = () => owner?.operation.execution().backoffMs ?? 100
  let disposed = false
  let initialised = false
  let failed = false
  let observerFailures = 0
  let exemptions: Array<AppDrainExemption> = []
  let exemptionVersion = -1
  let exemptionRead = 0
  let cancellation = 0
  let givingUp: Promise<void> = Promise.resolve()
  const tokens = new WeakMap<
    CoverageToken,
    {
      handle: DrainOperationHandle
      proofGeneration: number
      invalid: boolean
      writing: boolean
    }
  >()
  const active = (handle: DrainOperationHandle) => !disposed && owner?.operation.handle === handle
  const setWaiting = (value: boolean) => {
    const captured = owner
    if (captured === undefined || stalled()) return
    const wasWaiting = waiting()
    captured.operation.transition(value ? 'collecting' : 'covered')
    if (value && !wasWaiting && captured.operation.execution().running)
      captured.operation.retryNow()
    if (!value) {
      captured.timer?.cancel()
      captured.timer = undefined
      captured.leases.coverageReady(backoff())
    }
  }
  const cancelRetry = (transition?: string, keepDetail = stalled()) => {
    // Capture before delegating: no release is interpreted against a later selection.
    const captured = owner
    if (
      captured === undefined ||
      (transition !== undefined && captured.operation.report.transition !== transition)
    )
      return
    if (['closed', 'adopted', 'superseded'].includes(captured.operation.phase())) return
    captured.timer?.cancel()
    captured.timer = undefined
    captured.leases.coverageReady(0)
    captured.operation.transition(
      keepDetail ? 'failed' : 'covered',
      keepDetail ? { error: captured.lastError } : undefined,
    )
    captured.fenceRetry = false
    captured.validationRefused = false
  }
  const fenceRefused = (
    failureReason: PendingAppDrain['topics'][number]['reason'],
    error: unknown,
    token: CoverageToken | null = null,
  ) => {
    const captured = owner
    if (disposed || captured === undefined || stalled()) return false
    if (captured.leases.refuse(token) === 'ignored') return false
    reason(failureReason)
    captured.fenceRetry = true
    setWaiting(true)
    captured.lastError = error
    captured.validationRefused = token !== null
    // Host callers may never retry. Coverage still runs and arms the lease backstop.
    void Promise.resolve().then(() => {
      if (
        active(captured.operation.handle) &&
        waiting() &&
        !running() &&
        captured.timer === undefined
      )
        void run()
    })
    return false
  }
  const clock = params.durableClock
  const sameKey = (left: EvictionReport['key'], right: EvictionReport['key']) =>
    left.groupID === right.groupID && left.incarnation === right.incarnation
  const matchingExemptions = () =>
    selected.report === undefined
      ? []
      : exemptions.filter(
          (row) =>
            row.transition === selected.report?.transition && sameKey(row.key, selected.report.key),
        )
  const unbounded = (topicID: string) =>
    matchingExemptions().some(
      ({ scope }) =>
        (scope.kind === 'source' &&
          selected.report !== undefined &&
          sameKey(scope.key, selected.report.key)) ||
        (scope.kind === 'unbounded' && scope.topicID === topicID),
    )
  const exemptOccurrence = (entry: Occurrence) =>
    matchingExemptions().some(({ scope }) => {
      if (scope.kind === 'source')
        return selected.report !== undefined && sameKey(scope.key, selected.report.key)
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
  const unknownExemption = () =>
    matchingExemptions().some(
      ({ scope }) =>
        scope.kind === 'source' &&
        selected.report !== undefined &&
        sameKey(scope.key, selected.report.key),
    ) ||
    (set.open().length > 0 && set.open().every((obligation) => unbounded(obligation.topicID)))
  const refreshExemptions = async () => {
    const report = selected.report
    if (report === undefined || crypto.pending === undefined) return
    if (await params.isAdopted?.(report)) {
      if (selected.report !== report) return
      cancellation++
      setWaiting(false)
      release()
      set = createObligationSet(identifyFrame)
      progress().clear()
      settled.clear()
      if (owner?.operation.phase() !== 'failed') owner?.operation.transition('adopted')
      owner?.leases.close()
      params.onDeselected?.(report)
      owner = undefined
      exemptions = []
      exemptionVersion = -1
      for (const listener of [...listeners]) listener()
      return
    }
    const read = ++exemptionRead
    const before = clock?.current() ?? 0
    const rows = await crypto.pending.exemptions(report.key)
    if (selected.report !== report || read !== exemptionRead) return
    exemptions = rows
    exemptionVersion = before === (clock?.current() ?? 0) ? before : -1
  }
  const settled = new Set<string>()
  const listeners = new Set<() => void>()
  const authorityListeners = new Set<(authority: DrainAuthority | 'cancelled') => void>()
  let authority: DrainAuthority | undefined
  const checkAuthority = () => {
    const next = view.authority()
    if (next === authority) return
    authority = next
    if (next === 'closed') cancelRetry()
    for (const listener of [...authorityListeners]) listener(next)
  }
  const health = () => mux.observationHealth() + observerFailures
  const observing = () => mux.observing() && !failed
  // Observed bytes can release capacity even while intake is intentionally paused.
  // This permission never authorizes coverage admission or submission.
  const canStage = () => observing() || (!failed && !holder.budget.available())
  const observationReason = () =>
    holder.budget.available() ? ('observation-lost' as const) : ('fetch-capacity' as const)
  const refreshCoverageHealth = (coveredItem?: DrainProgress) => {
    const operation = owner?.operation
    if (operation === undefined) return
    const id = [...operation.progress].find(([, item]) => item === coveredItem)?.[0]
    operation.invalidateProof(health(), id)
  }
  const idOf = (entry: Occurrence) =>
    JSON.stringify([entry.topicID, entry.position, identifyFrame(entry.topicID, entry.bytes)])
  const reason = (value: PendingAppDrain['topics'][number]['reason']) => {
    for (const item of progress().values()) item.reason = value
  }
  const observeOccurrence = (entry: Omit<Occurrence, 'epoch'>) => {
    const { topicID, position, bytes } = entry
    if (!disposed && view.authority() === 'closed') return
    const obligations = set.open().filter((entry) => entry.topicID === topicID)
    if (obligations.length === 0) return
    const occurrence: Occurrence = {
      topicID: topicID,
      position,
      bytes: bytes,
      epoch: null,
    }
    const id = idOf(occurrence)
    if (settled.has(id) || exemptOccurrence(occurrence)) {
      holder.release(topicID, position)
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
    const version = set.version()
    set.add(occurrence)
    if (set.version() === version) return
    if (occurrence.epoch === null) observerFailures++
    for (const obligation of obligations) {
      if (occurrence.epoch !== null && !obligation.evicted.includes(occurrence.epoch)) continue
      // Holder ownership can end before staging starts. The obligation keeps its own charge.
      if (!reservation.active()) reservation.open(mux.outstandingAppRequests(), [])
      reservation.state(obligation).retain(occurrence)
      const item = progress().get(obligationKey(obligation))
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
  const resnapshot = () => {
    if (selected.report === undefined) return
    const heldFrames = lane.heldFrames()
    set.seed({
      obligations: enumerateObligations({
        report: selected.report,
        relevantProtocols: params.relevantProtocols,
        segments: view.segments(),
        heldFrames,
      }),
      heldFrames: [],
      openOnce: [],
      unmatchedPending: [],
      frameEpoch: observedEpoch,
    })
    for (const obligation of set.open()) {
      const key = obligationKey(obligation)
      if (!progress().has(key))
        progress().set(key, {
          prefixUnknown: false,
          frontier: null,
          proof: {
            generation: owner?.operation.proofGeneration() ?? 0,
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
  const release = () => {
    for (const obligation of set.open()) reservation.releaseObligation(obligation)
    reservation.close()
  }
  const select = (report: EvictionReport) => {
    const previous = owner
    const prior = previous?.operation.report
    const sameSelection =
      prior !== undefined &&
      prior.transition === report.transition &&
      prior.lifecycleGeneration === report.lifecycleGeneration &&
      sameKey(prior.key, report.key)
    const sameReport =
      sameSelection &&
      prior.path === report.path &&
      prior.fromEpoch === report.fromEpoch &&
      prior.toEpoch === report.toEpoch &&
      prior.removal === report.removal &&
      JSON.stringify(prior.evicted) === JSON.stringify(report.evicted)
    if (sameSelection && previous?.operation.phase() !== 'closed') {
      if (!sameReport) throw new TypeError('Contradictory app drain report for active selection')
      return
    }
    if (prior !== undefined) params.onDeselected?.(prior)
    if (previous !== undefined) {
      previous.timer?.cancel()
      previous.leases.close()
      if (previous.operation.phase() !== 'failed' && previous.operation.phase() !== 'closed')
        previous.operation.transition('superseded')
    }
    for (const { key, state } of holder.budget.obligations()) {
      const [groupID, incarnation, generation, transition] = JSON.parse(key) as [
        string,
        number,
        number,
        string,
      ]
      if (
        groupID !== report.key.groupID ||
        incarnation !== report.key.incarnation ||
        (generation === report.lifecycleGeneration && transition === report.transition)
      )
        continue
      // Supersession retires accounting ownership, never the only copy of received bytes.
      for (const entry of state.retained()) holder.add(entry)
      holder.budget.releaseObligation(key)
    }
    release()
    set = createObligationSet(identifyFrame)
    settled.clear()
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
        if (active(operation.handle)) arm(owner)
      },
    })
    const leases = createOperationLeases({
      handle: operation.handle,
      hold: params.holdCheckpoints ?? (() => () => {}),
      active,
    })
    owner = { operation, leases, fenceRetry: false, validationRefused: false }
    operation.transition('covered')
    exemptions = []
    exemptionVersion = -1
    resnapshot()
  }
  const applyExemptions = () => {
    // Failed observers may leave bytes in the holder without an indexed occurrence.
    for (const entry of holder.entries()) {
      const occurrence = {
        topicID: entry.topicID,
        position: entry.logPosition,
        bytes: entry.bytes,
        epoch: null,
      }
      if (exemptOccurrence(occurrence)) holder.release(entry.topicID, entry.logPosition)
    }
    for (const obligation of set.open()) {
      for (const [id, entry] of obligation.occurrences) {
        if (!exemptOccurrence(entry)) continue
        settled.add(idOf(entry))
        obligation.occurrences.delete(id)
        reservation.state(obligation).settle(entry)
        holder.release(entry.topicID, entry.position)
      }
      const item = progress().get(obligationKey(obligation))
      if (item === undefined) continue
      if (item.proof.exempted) {
        item.proof.complete = false
        item.proof.exempted = false
      }
      const finite = matchingExemptions().some(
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
      if (unbounded(obligation.topicID) || (finite && obligation.occurrences.size === 0)) {
        item.proof.complete = true
        item.proof.exempted = true
        reservation.releaseObligation(obligation)
      }
    }
  }
  const unreadableExtent = (obligation: ReturnType<typeof set.open>[number]) => {
    const frozen = params.frozenEpoch?.()
    return (
      frozen !== undefined &&
      [...obligation.occurrences.values()].some((occurrence) => {
        const epoch = crypto.frameEpoch(occurrence.bytes)
        return epoch !== null && epoch > frozen
      })
    )
  }
  const covered = () => [...progress().values()].every((item) => item.proof.complete)
  const settleExemptions = () => {
    applyExemptions()
    if (!covered()) return
    setWaiting(false)
    reservation.close()
    for (const listener of [...listeners]) listener()
  }
  const arm = (captured: SelectedOperation | undefined) => {
    if (
      captured === undefined ||
      !active(captured.operation.handle) ||
      !initialised ||
      !waiting() ||
      running()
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
      void run()
    })
  }
  const schedule = (delay: number) => owner?.operation.requestRetry(delay)
  const run = async () => {
    if (disposed || !waiting() || !initialised) return
    checkAuthority()
    await owner?.operation.runTurn()
  }
  const execute = async (handle: DrainOperationHandle) => {
    const captured = owner
    if (captured === undefined || !active(handle)) return
    const report = captured.operation.report
    const turn = cancellation
    let madeProgress = false
    try {
      if (view.authority() === 'closed') {
        release()
        setWaiting(false)
        return
      }
      if (view.authority() === 'held') {
        reason('held')
        return
      }
      // A fence refusal remains visible for one backoff even with complete frame coverage.
      if (captured.fenceRetry) {
        captured.fenceRetry = false
        return
      }
      resnapshot()
      refreshCoverageHealth()
      if (!canStage() && !unknownExemption()) {
        void refreshExemptions().catch((error: unknown) => {
          captured.lastError = error
        })
        reason(observationReason())
        return
      }
      if (
        (!covered() || matchingExemptions().length > 0) &&
        exemptionVersion !== (clock?.current() ?? 0)
      )
        await refreshExemptions()
      if (turn !== cancellation || disposed || !active(handle)) return
      applyExemptions()
      if (
        unknownExemption() ||
        (matchingExemptions().length > 0 && covered() && view.authority() !== 'unreadable')
      ) {
        settleExemptions()
        return
      }
      if (!canStage()) {
        reason(observationReason())
        return
      }
      if (!reservation.active()) reservation.open(mux.outstandingAppRequests(), [])
      for (const obligation of set.open()) {
        const item = progress().get(obligationKey(obligation))
        if (item === undefined || item.proof.complete) continue
        if (view.authority() === 'closed') return
        if (view.authority() === 'held') {
          reason('held')
          return
        }
        // A null cursor keeps prefix-unknown visible but does not prevent staging known bytes.
        if (item.frontier === null) item.frontier = await view.frontier(obligation)
        if (!active(handle) || turn !== cancellation) return
        reservation.state(obligation).prefixUnknown ||= item.prefixUnknown
        const frontier = item.frontier
        const result = await runDrainAttempt({
          obligation,
          frontier: item.frontier,
          reservation,
          deadlineMs: APP_PULL_DEADLINE_MS,
          budget: { pages: 4 },
          fetch: async (after, limit, signal, drainTicket) => {
            if (
              !active(handle) ||
              turn !== cancellation ||
              view.authority() === 'closed' ||
              view.authority() === 'held'
            )
              throw new Error('Drain source held')
            mux.retainTopic(obligation.topicID)
            const page = await mux.fetchTopic({
              topicID: obligation.topicID,
              ...(after === null ? {} : { after }),
              limit,
              signal,
              drainTicket,
            })
            if (item.proof.targetHead === null) item.proof.targetHead = page.head
            return page
          },
          classify: (message) => {
            if (
              disposed ||
              selected.report !== report ||
              turn !== cancellation ||
              view.authority() === 'closed'
            )
              return 'skip'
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
              selected.report !== report ||
              turn !== cancellation ||
              !canStage() ||
              view.authority() === 'closed' ||
              view.authority() === 'held'
            )
              throw new Error('Drain source held')
            if (view.authority() === 'unreadable') throw new Error('Drain source unreadable')
            const result = await view.stage(obligation, occurrence)
            madeProgress = true
            settled.add(idOf(occurrence))
            holder.release(occurrence.topicID, occurrence.position)
            return result
          },
        })
        if (
          disposed ||
          selected.report !== report ||
          turn !== cancellation ||
          view.authority() === 'closed'
        )
          return
        if (!observing()) {
          refreshCoverageHealth()
          reason(observationReason())
          return
        }
        if (view.authority() === 'held') {
          reason('held')
          return
        }
        // Rebuild other obligations' head coverage after a mid-traversal pause.
        // Their already traversed prefixes remain valid.
        refreshCoverageHealth(item)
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
      if (view.authority() === 'unreadable' && set.open().length > 0) {
        reason('source-unreadable')
        return
      }
      if (params.unreadableSource?.()) {
        captured.lastError = new AppDrainSourceUnreadableError()
        reason('source-unreadable')
        return
      }
      if (covered()) {
        captured.fenceRetry = false
        if (madeProgress) captured.operation.retryNow()
        setWaiting(false)
        reservation.close()
        for (const listener of [...listeners]) listener()
      }
    } catch (error) {
      if (!active(handle)) return
      captured.lastError = error
      reason('fetch-failed')
    } finally {
      if (active(handle)) {
        checkAuthority()
        const pending = [...progress().values()].filter((item) => !item.proof.complete)
        if (madeProgress && pending.length > 0 && pending.every((item) => item.reason === 'budget'))
          captured.operation.retryNow()
      }
    }
  }
  const context: AdmissionContext = {
    admit: (report) => {
      if (disposed) return null
      select(report)
      if (stalled()) return null
      resnapshot()
      refreshCoverageHealth()
      applyExemptions()
      if (exemptionVersion !== (clock?.current() ?? 0) && matchingExemptions().length > 0)
        return null
      const exemption = exemptionVersion === (clock?.current() ?? 0) && unknownExemption()
      if (!exemption && !observing()) {
        reason(observationReason())
        return null
      }
      if (
        !exemption &&
        (params.unreadableSource?.() ||
          (view.authority() === 'unreadable' && set.open().length > 0))
      ) {
        if (owner !== undefined) owner.lastError = new AppDrainSourceUnreadableError()
        reason('source-unreadable')
        return null
      }
      if (view.authority() === 'held') {
        reason('held')
        return null
      }
      if (view.authority() === 'closed' || (!exemption && !covered())) return null
      const token: CoverageToken = {
        basis: exemption ? 'exemption' : 'coverage',
        transition: report.transition,
        key: { ...report.key },
        lifecycleGeneration: report.lifecycleGeneration,
        version: set.version(),
        observationHealth: health(),
        durable: { writeVersion: clock?.current() ?? 0, retainedIngress: holder.version() },
      }
      const captured = owner
      if (captured === undefined) return null
      const lease = captured.leases.acquireToken(token)
      captured.validationRefused = lease.refused
      tokens.set(token, {
        handle: captured.operation.handle,
        proofGeneration: captured.operation.proofGeneration(),
        invalid: false,
        writing: false,
      })
      return token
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
      if (state !== undefined) {
        state.invalid = true
        if (active(state.handle)) owner?.leases.settleToken(token)
      }
    },
    validate: (token: CoverageToken, submit) => {
      const state = tokens.get(token)
      if (
        state === undefined ||
        !active(state.handle) ||
        owner === undefined ||
        owner.leases.tokenState(token) === null
      )
        return false
      const report = owner.operation.report
      if (
        token.transition !== state.handle.selection.transition ||
        !sameKey(token.key, state.handle.selection.key) ||
        token.lifecycleGeneration !== state.handle.selection.lifecycleGeneration ||
        state.proofGeneration !== owner.operation.proofGeneration()
      )
        return false
      if (
        state.invalid ||
        state.writing ||
        (clock !== undefined &&
          token.durable.writeVersion !== submit.startVersion(token.key.groupID))
      )
        return fenceRefused('fence-retry', new Error('durable-changed'), token)
      if (token.basis === 'exemption') {
        if (exemptionVersion !== (clock?.current() ?? 0) || !unknownExemption()) return false
      }
      if (token.basis !== 'exemption' && (!observing() || token.observationHealth !== health())) {
        return fenceRefused(observationReason(), new Error('App drain observation lost'), token)
      }
      if (token.durable.retainedIngress !== holder.version()) {
        return fenceRefused(
          'fence-retry',
          new Error('App drain fence invalidated by durable ingress change'),
          token,
        )
      }
      if (token.basis !== 'exemption' && token.version !== set.version()) {
        return fenceRefused(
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
      const observationResumed = capacityResumed && observing()
      if (
        disposed ||
        !waiting() ||
        !released ||
        !holder.budget.available() ||
        (!observationResumed &&
          ![...progress().values()].some(
            (item) =>
              !item.proof.complete &&
              (item.reason === 'fetch-capacity' ||
                (item.reason === 'observation-lost' && observing())),
          ))
      )
        return
      if (running()) {
        if (observationResumed || requestsSettled) owner?.operation.retryNow()
        return
      }
      owner?.operation.retryNow()
    })
  })
  void params.initialised.then(
    () => {
      initialised = true
      for (const entry of subscription.entries) inherited(entry)
      if (waiting()) void run()
    },
    () => {},
  )
  const serialGiveUp = (work: () => Promise<void>) => {
    const next = givingUp.then(work)
    givingUp = next.catch(() => {})
    return next
  }
  const assertSelected = (report: EvictionReport) => {
    if (disposed || selected.report !== report) throw new AppDrainSupersededError()
  }
  const writeExemption = async (
    report: EvictionReport,
    scope: ExemptionScope,
    cause: AppDrainExemption['cause'],
    drop?: { frameID: string; topicID: string; position: string },
  ) => {
    assertSelected(report)
    if (crypto.pending === undefined) return
    const adopted = await params.isAdopted?.(report)
    assertSelected(report)
    if (adopted) throw new TypeError('App drain transition is already adopted')
    const exemption: AppDrainExemption = {
      id: globalThis.crypto.randomUUID(),
      key: { ...report.key },
      transition: report.transition,
      scope,
      cause,
      at: params.now(),
    }
    await crypto.pending.abandon({ exemption, ...(drop === undefined ? {} : { drop }) })
    params.onAbandoned?.({ id: exemption.id, exemption })
    assertSelected(report)
    await refreshExemptions()
    assertSelected(report)
  }
  return {
    refreshExemptions,
    giveUp: (cause, options = {}) => {
      const report = selected.report
      return serialGiveUp(async () => {
        if (report === undefined) {
          if (options.topics?.length) throw new TypeError('Unknown or stale app drain topic')
          return
        }
        assertSelected(report)
        await refreshExemptions()
        if (selected.report === undefined) {
          if (options.topics?.length) throw new TypeError('Unknown or stale app drain topic')
          return
        }
        assertSelected(report)
        resnapshot()
        applyExemptions()
        const open = set
          .open()
          .filter(
            (obligation) =>
              params.unreadableSource?.() ||
              !progress().get(obligationKey(obligation))?.proof.complete,
          )
        if (
          options.topics?.some(
            (topic) =>
              !set
                .open()
                .some(
                  (obligation) =>
                    obligation.topicID === topic &&
                    (open.includes(obligation) ||
                      progress().get(obligationKey(obligation))?.proof.exempted),
                ),
          )
        )
          throw new TypeError('Unknown or stale app drain topic')
        const targeted = open.filter(
          (obligation) =>
            options.topics === undefined || options.topics.includes(obligation.topicID),
        )
        if (targeted.length === 0) {
          if (params.unreadableSource?.() && options.topics === undefined) {
            if (!options.unknownExtent) throw new AppDrainUnknownExtentError()
            await writeExemption(report, { kind: 'source', key: { ...report.key } }, cause)
            settleExemptions()
          }
          return
        }
        if (
          !options.unknownExtent &&
          (!observing() ||
            params.unreadableSource?.() ||
            targeted.some(
              (obligation) =>
                unreadableExtent(obligation) ||
                progress().get(obligationKey(obligation))?.proof.targetHead == null,
            ))
        )
          throw new AppDrainUnknownExtentError()
        if (cause !== 'skip') {
          await writeExemption(report, { kind: 'source', key: { ...report.key } }, cause)
          cancellation++
        } else if (options.unknownExtent && targeted.length === open.length) {
          await writeExemption(report, { kind: 'source', key: { ...report.key } }, cause)
        } else if (options.unknownExtent) {
          for (const obligation of targeted)
            await writeExemption(
              report,
              {
                kind: 'unbounded',
                topicID: obligation.topicID,
                after: progress().get(obligationKey(obligation))?.frontier ?? null,
              },
              cause,
            )
        } else {
          await writeExemption(
            report,
            {
              kind: 'topics',
              topics: targeted.map((obligation) => ({
                protocol: obligation.protocol,
                topicID: obligation.topicID,
                after: progress().get(obligationKey(obligation))?.frontier ?? null,
                targetHead: progress().get(obligationKey(obligation))?.proof.targetHead ?? null,
              })),
            },
            cause,
          )
        }
        cancellation++
        settleExemptions()
      }).then(() => {
        if (report === undefined || selected.report !== report) return
        if (cause === 'skip') owner?.leases.coverageReady(0)
        else cancelRetry(report.transition)
      })
    },
    drop: (frame) =>
      serialGiveUp(async () => {
        await refreshExemptions()
        resnapshot()
        applyExemptions()
        const obligated = set
          .open()
          .some(
            (obligation) =>
              obligation.topicID === frame.topicID &&
              !progress().get(obligationKey(obligation))?.proof.complete,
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
        const report = selected.report
        if (report === undefined) return
        await writeExemption(report, { kind: 'occurrence', ...frame }, 'drop-frame', frame)
        assertSelected(report)
        applyExemptions()
      }),
    context: () => context,
    yielded: (report) => {
      if (disposed) return
      select(report)
      setWaiting(true)
      if (running()) owner?.operation.retryNow()
      if (owner?.timer === undefined) void run()
    },
    retrySubmission: (report, error) => {
      if (disposed) return
      select(report)
      if (stalled()) return
      const captured = owner
      if (captured === undefined) return
      if (!captured.validationRefused) fenceRefused('fence-retry', error)
      captured.validationRefused = false
      captured.lastError = error
      schedule(backoff())
    },
    cancelRetry,
    retryNow: () => {
      if (disposed) return
      checkAuthority()
      const captured = owner
      if (captured === undefined) return
      captured.timer?.cancel()
      captured.timer = undefined
      captured.fenceRetry = false
      captured.operation.retryNow()
      if (waiting()) void run()
    },
    detail: () => {
      if (owner === undefined || (!disposed && !waiting() && !stalled())) return null
      const detail = disposed ? (owner.closedDetail ?? null) : owner.operation.detail()
      if (detail === null) return null
      return {
        ...detail,
        key: { ...detail.key },
        evicted: [...detail.evicted],
        lastError: owner.lastError,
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
      disposed = true
      if (owner !== undefined) {
        // Preserve host diagnostics after retirement without preserving admission authority.
        const detail = owner.operation.detail()
        if (detail !== null) owner.closedDetail = { ...detail, nextRetryAt: null }
        owner.timer?.cancel()
        owner.leases.close()
        if (owner.operation.phase() !== 'failed') owner.operation.transition('closed')
      }
      for (const listener of [...authorityListeners]) listener('cancelled')
      authorityListeners.clear()
      owner?.timer?.cancel()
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
