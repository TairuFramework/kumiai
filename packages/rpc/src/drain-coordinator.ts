import type { StoredMessage } from '@kumiai/hub-protocol'
import { getRetryDelay, onAbort, ScheduledTimeout } from '@sozai/async'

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

type Progress = {
  exempted?: boolean
  prefixUnknown: boolean
  frontier: string | null
  complete: boolean
  reason: PendingAppDrain['topics'][number]['reason'] | 'budget'
  targetHead: string | null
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
  let current: EvictionReport | undefined
  let admitted: EvictionReport | undefined
  let disposed = false
  let initialised = false
  let failed = false
  let observerFailures = 0
  let attempts = 0
  let nextRetryAt: number | null = null
  let lastError: unknown
  let fenceRetry = false
  let timer: ScheduledTimeout | undefined
  let backoff = 100
  let running = false
  let rerun = false
  let waiting = false
  let stalled = false
  let exemptions: Array<AppDrainExemption> = []
  let exemptionVersion = -1
  let exemptionRead = 0
  let cancellation = 0
  let givingUp: Promise<void> = Promise.resolve()
  let retryCheckpointHold: (() => void) | undefined
  let retryReleaseTimer: ReturnType<typeof setTimeout> | undefined
  let validationRefused = false
  const holds = new Map<CoverageToken, () => void>()
  const tokens = new WeakMap<
    CoverageToken,
    {
      invalid: boolean
      writing: boolean
      retrySuppressed: boolean
      refused: boolean
    }
  >()
  const releaseRetry = (transition?: string) => {
    if (transition !== undefined && current?.transition !== transition) return
    clearTimeout(retryReleaseTimer)
    retryReleaseTimer = undefined
    retryCheckpointHold?.()
    retryCheckpointHold = undefined
  }
  const setWaiting = (value: boolean) => {
    if (value && stalled) return
    waiting = value
    if (!value) {
      timer?.cancel()
      timer = undefined
      nextRetryAt = null
    }
    clearTimeout(retryReleaseTimer)
    retryReleaseTimer = undefined
    // Coverage can finish before a host reselects. Give it one backoff to recapture.
    if (!value && retryCheckpointHold !== undefined)
      retryReleaseTimer = setTimeout(() => {
        retryReleaseTimer = undefined
        if (!waiting) releaseRetry()
      }, backoff)
  }
  const cancelRetry = (transition?: string, keepDetail = stalled) => {
    if (transition !== undefined && current?.transition !== transition) return
    setWaiting(false)
    releaseRetry()
    // A fatal worker stops retrying but must keep its failure visible.
    stalled = keepDetail
    fenceRetry = false
    validationRefused = false
  }
  const releaseToken = (token: CoverageToken) => {
    holds.get(token)?.()
    holds.delete(token)
  }
  const releaseHold = () => {
    for (const token of holds.keys()) releaseToken(token)
    releaseRetry()
    validationRefused = false
  }
  const fenceRefused = (
    failureReason: PendingAppDrain['topics'][number]['reason'],
    error: unknown,
    state?: NonNullable<ReturnType<typeof tokens.get>>,
  ) => {
    if (disposed || stalled || state?.refused) return false
    if (state !== undefined) state.refused = true
    // A second refusal under continuous suppression comes from another writer.
    // Let checkpoints run after this attempt instead of extending suppression forever.
    if (retryCheckpointHold !== undefined || state?.retrySuppressed) releaseRetry()
    else retryCheckpointHold = params.holdCheckpoints?.()
    reason(failureReason)
    fenceRetry = true
    setWaiting(true)
    lastError = error
    validationRefused = state !== undefined
    // Handle/host callers may never retry. Still finish coverage and arm the backstop.
    void Promise.resolve().then(() => {
      if (waiting && !running && timer === undefined) void run()
    })
    return false
  }
  const clock = params.durableClock
  const sameKey = (left: EvictionReport['key'], right: EvictionReport['key']) =>
    left.groupID === right.groupID && left.incarnation === right.incarnation
  const matchingExemptions = () =>
    current === undefined
      ? []
      : exemptions.filter(
          (row) => row.transition === current?.transition && sameKey(row.key, current.key),
        )
  const unbounded = (topicID: string) =>
    matchingExemptions().some(
      ({ scope }) =>
        (scope.kind === 'source' && current !== undefined && sameKey(scope.key, current.key)) ||
        (scope.kind === 'unbounded' && scope.topicID === topicID),
    )
  const exemptOccurrence = (entry: Occurrence) =>
    matchingExemptions().some(({ scope }) => {
      if (scope.kind === 'source') return current !== undefined && sameKey(scope.key, current.key)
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
        scope.kind === 'source' && current !== undefined && sameKey(scope.key, current.key),
    ) ||
    (set.open().length > 0 && set.open().every((obligation) => unbounded(obligation.topicID)))
  const refreshExemptions = async () => {
    const report = current
    if (report === undefined || crypto.pending === undefined) return
    if (await params.isAdopted?.(report)) {
      if (current !== report) return
      cancellation++
      setWaiting(false)
      release()
      set = createObligationSet(identifyFrame)
      progress.clear()
      settled.clear()
      params.onDeselected?.(report)
      current = undefined
      admitted = undefined
      releaseHold()
      exemptions = []
      exemptionVersion = -1
      for (const listener of [...listeners]) listener()
      return
    }
    const read = ++exemptionRead
    const before = clock?.current() ?? 0
    const rows = await crypto.pending.exemptions(report.key)
    if (current !== report || read !== exemptionRead) return
    exemptions = rows
    exemptionVersion = before === (clock?.current() ?? 0) ? before : -1
  }
  const progress = new Map<string, Progress>()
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
  let coverageHealth = health()
  const refreshCoverageHealth = (coveredItem?: Progress) => {
    const next = health()
    if (next === coverageHealth) return
    coverageHealth = next
    for (const item of progress.values()) {
      if (item === coveredItem) continue
      item.complete = false
      item.exempted = false
      item.targetHead = null
    }
  }
  const idOf = (entry: Occurrence) =>
    JSON.stringify([entry.topicID, entry.position, identifyFrame(entry.topicID, entry.bytes)])
  const reason = (value: PendingAppDrain['topics'][number]['reason']) => {
    for (const item of progress.values()) item.reason = value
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
      const item = progress.get(obligationKey(obligation))
      if (item !== undefined) {
        if (item.complete) {
          if (item.exempted) item.frontier = item.targetHead
          item.targetHead = null
          item.exempted = false
        }
        item.complete = false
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
    if (current === undefined) return
    const heldFrames = lane.heldFrames()
    set.seed({
      obligations: enumerateObligations({
        report: current,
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
      if (!progress.has(key))
        progress.set(key, {
          prefixUnknown: false,
          frontier: null,
          complete: false,
          reason: 'fetch-failed',
          targetHead: null,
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
    if (
      current !== undefined &&
      current.transition === report.transition &&
      current.lifecycleGeneration === report.lifecycleGeneration &&
      current.key.groupID === report.key.groupID &&
      current.key.incarnation === report.key.incarnation
    )
      return
    if (current !== undefined) params.onDeselected?.(current)
    timer?.cancel()
    timer = undefined
    nextRetryAt = null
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
    progress.clear()
    settled.clear()
    current = { ...report, key: { ...report.key }, evicted: [...report.evicted] }
    admitted = undefined
    stalled = false
    releaseHold()
    exemptions = []
    exemptionVersion = -1
    attempts = 0
    lastError = undefined
    fenceRetry = false
    backoff = 100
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
      const item = progress.get(obligationKey(obligation))
      if (item === undefined) continue
      if (item.exempted) {
        item.complete = false
        item.exempted = false
      }
      const finite = matchingExemptions().some(
        ({ scope }) =>
          scope.kind === 'topics' &&
          scope.topics.some(
            (topic) =>
              topic.topicID === obligation.topicID &&
              topic.protocol === obligation.protocol &&
              topic.targetHead !== null &&
              item.targetHead !== null &&
              topic.targetHead >= item.targetHead &&
              (topic.after === null || (item.frontier !== null && topic.after <= item.frontier)),
          ),
      )
      if (unbounded(obligation.topicID) || (finite && obligation.occurrences.size === 0)) {
        item.complete = true
        item.exempted = true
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
  const covered = () => [...progress.values()].every((item) => item.complete)
  const settleExemptions = () => {
    applyExemptions()
    if (!covered()) return
    setWaiting(false)
    reservation.close()
    for (const listener of [...listeners]) listener()
  }
  const schedule = (delay: number) => {
    if (disposed || !waiting || timer !== undefined) return
    nextRetryAt = params.now() + delay
    timer = ScheduledTimeout.in(delay)
    onAbort(timer.signal, () => {
      timer = undefined
      nextRetryAt = null
      void run()
    })
  }
  const run = async () => {
    if (disposed || !waiting || !initialised) return
    checkAuthority()
    if (running) {
      rerun = true
      return
    }
    running = true
    const selected = current
    const turn = cancellation
    let madeProgress = false
    attempts++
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
      if (fenceRetry) {
        fenceRetry = false
        return
      }
      resnapshot()
      refreshCoverageHealth()
      if (!canStage() && !unknownExemption()) {
        void refreshExemptions().catch((error: unknown) => {
          lastError = error
        })
        reason(observationReason())
        return
      }
      if (
        (!covered() || matchingExemptions().length > 0) &&
        exemptionVersion !== (clock?.current() ?? 0)
      )
        await refreshExemptions()
      if (turn !== cancellation || disposed) return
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
        const item = progress.get(obligationKey(obligation))
        if (item === undefined || item.complete) continue
        if (view.authority() === 'closed') return
        if (view.authority() === 'held') {
          reason('held')
          return
        }
        // A null cursor keeps prefix-unknown visible but does not prevent staging known bytes.
        if (item.frontier === null) item.frontier = await view.frontier(obligation)
        reservation.state(obligation).prefixUnknown ||= item.prefixUnknown
        const frontier = item.frontier
        const result = await runDrainAttempt({
          obligation,
          frontier: item.frontier,
          reservation,
          deadlineMs: APP_PULL_DEADLINE_MS,
          budget: { pages: 4 },
          fetch: async (after, limit, signal, drainTicket) => {
            if (disposed || view.authority() === 'closed' || view.authority() === 'held')
              throw new Error('Drain source held')
            mux.retainTopic(obligation.topicID)
            const page = await mux.fetchTopic({
              topicID: obligation.topicID,
              ...(after === null ? {} : { after }),
              limit,
              signal,
              drainTicket,
            })
            if (item.targetHead === null) item.targetHead = page.head
            return page
          },
          classify: (message) => {
            if (
              disposed ||
              current !== selected ||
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
              current !== selected ||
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
          current !== selected ||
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
          item.frontier = result.frontier
          madeProgress ||= result.frontier !== frontier
        }
        if (view.authority() === 'unreadable' || unreadableExtent(obligation))
          item.reason = 'source-unreadable'
        else if (result.kind === 'settled') {
          item.complete = true
          reservation.releaseObligation(obligation)
        } else if (result.kind === 'prefix-unknown') {
          item.complete = true
          item.reason = 'prefix-unknown'
          reservation.releaseObligation(obligation)
        } else item.reason = result.reason === 'busy' ? 'fetch-capacity' : result.reason
      }
      if (view.authority() === 'unreadable' && set.open().length > 0) {
        reason('source-unreadable')
        return
      }
      if (params.unreadableSource?.()) {
        lastError = new AppDrainSourceUnreadableError()
        reason('source-unreadable')
        return
      }
      if (covered()) {
        fenceRetry = false
        if (madeProgress) backoff = 100
        setWaiting(false)
        reservation.close()
        for (const listener of [...listeners]) listener()
      }
    } catch (error) {
      lastError = error
      reason('fetch-failed')
    } finally {
      checkAuthority()
      running = false
      if (waiting && !disposed) {
        const pending = [...progress.values()].filter((item) => !item.complete)
        const budgetProgress =
          madeProgress && pending.length > 0 && pending.every((item) => item.reason === 'budget')
        if (budgetProgress) backoff = 100
        const delay = rerun || budgetProgress ? 0 : backoff
        rerun = false
        schedule(delay)
        if (delay !== 0)
          backoff = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: backoff, multiplier: 2, maxMs: 15_000, jitter: false },
            },
            2,
          )
      }
    }
  }
  const context: AdmissionContext = {
    admit: (report) => {
      select(report)
      if (stalled) return null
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
        lastError = new AppDrainSourceUnreadableError()
        reason('source-unreadable')
        return null
      }
      if (view.authority() === 'held') {
        reason('held')
        return null
      }
      if (view.authority() === 'closed' || (!exemption && !covered())) return null
      admitted = { ...report, key: { ...report.key } }
      const token: CoverageToken = {
        basis: exemption ? 'exemption' : 'coverage',
        transition: report.transition,
        key: { ...report.key },
        lifecycleGeneration: report.lifecycleGeneration,
        version: set.version(),
        observationHealth: health(),
        durable: { writeVersion: clock?.current() ?? 0, retainedIngress: holder.version() },
      }
      const release = params.holdCheckpoints?.()
      if (release !== undefined) holds.set(token, release)
      // Transfer retry suppression only after the new token owns its hold.
      const retrySuppressed = retryCheckpointHold !== undefined
      releaseRetry()
      validationRefused = false
      stalled = false
      tokens.set(token, { invalid: false, writing: false, retrySuppressed, refused: false })
      return token
    },
    advanceExpected: (token, tx) => {
      const state = tokens.get(token)
      if (state === undefined) return
      try {
        const start = tx.startWriteVersion(token.key.groupID)
        if (state.writing || !tx.isRoot() || start !== token.durable.writeVersion)
          state.invalid = true
        state.writing = true
        let stop = () => {}
        const observe = () => {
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
        releaseToken(token)
      }
    },
    validate: (token: CoverageToken, submit) => {
      if (
        admitted === undefined ||
        current === undefined ||
        token.transition !== admitted.transition ||
        !sameKey(token.key, admitted.key) ||
        token.lifecycleGeneration !== admitted.lifecycleGeneration ||
        token.transition !== current.transition ||
        !sameKey(token.key, current.key) ||
        token.lifecycleGeneration !== current.lifecycleGeneration
      )
        return false
      const state = tokens.get(token)
      if (state === undefined) return false
      if (
        state.invalid ||
        state.writing ||
        (clock !== undefined &&
          token.durable.writeVersion !== submit.startVersion(token.key.groupID))
      )
        return fenceRefused('fence-retry', new Error('durable-changed'), state)
      if (token.basis === 'exemption') {
        if (exemptionVersion !== (clock?.current() ?? 0) || !unknownExemption()) return false
      }
      if (token.basis !== 'exemption' && (!observing() || token.observationHealth !== health())) {
        return fenceRefused(observationReason(), new Error('App drain observation lost'), state)
      }
      if (token.durable.retainedIngress !== holder.version()) {
        return fenceRefused(
          'fence-retry',
          new Error('App drain fence invalidated by durable ingress change'),
          state,
        )
      }
      if (token.basis !== 'exemption' && token.version !== set.version()) {
        return fenceRefused(
          'fence-retry',
          new Error('App drain fence invalidated by occurrence change'),
          state,
        )
      }
      return (
        (token.basis === 'coverage' || token.basis === 'exemption') &&
        admitted !== undefined &&
        token.transition === admitted.transition &&
        token.key.groupID === admitted.key.groupID &&
        token.key.incarnation === admitted.key.incarnation &&
        token.lifecycleGeneration === admitted.lifecycleGeneration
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
        !waiting ||
        !released ||
        !holder.budget.available() ||
        (!observationResumed &&
          ![...progress.values()].some(
            (item) =>
              !item.complete &&
              (item.reason === 'fetch-capacity' ||
                (item.reason === 'observation-lost' && observing())),
          ))
      )
        return
      if (running) {
        // Capacity may return before the attempt records its refusal reason.
        if (observationResumed || requestsSettled) {
          backoff = 100
          rerun = true
        }
        return
      }
      timer?.cancel()
      timer = undefined
      backoff = 100
      schedule(0)
    })
  })
  void params.initialised.then(
    () => {
      initialised = true
      for (const entry of subscription.entries) inherited(entry)
      if (waiting) void run()
    },
    () => {},
  )
  const serialGiveUp = (work: () => Promise<void>) => {
    const next = givingUp.then(work)
    givingUp = next.catch(() => {})
    return next
  }
  const assertSelected = (report: EvictionReport) => {
    if (disposed || current !== report) throw new AppDrainSupersededError()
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
      const report = current
      return serialGiveUp(async () => {
        if (report === undefined) {
          if (options.topics?.length) throw new TypeError('Unknown or stale app drain topic')
          return
        }
        assertSelected(report)
        await refreshExemptions()
        if (current === undefined) {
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
              params.unreadableSource?.() || !progress.get(obligationKey(obligation))?.complete,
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
                      progress.get(obligationKey(obligation))?.exempted),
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
                progress.get(obligationKey(obligation))?.targetHead == null,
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
                after: progress.get(obligationKey(obligation))?.frontier ?? null,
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
                after: progress.get(obligationKey(obligation))?.frontier ?? null,
                targetHead: progress.get(obligationKey(obligation))?.targetHead ?? null,
              })),
            },
            cause,
          )
        }
        cancellation++
        settleExemptions()
      }).then(() => {
        if (report === undefined || current !== report) return
        if (cause === 'skip') releaseRetry(report.transition)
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
              !progress.get(obligationKey(obligation))?.complete,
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
        const report = current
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
      if (timer === undefined) void run()
    },
    retrySubmission: (report, error) => {
      if (disposed) return
      select(report)
      if (stalled) return
      if (!validationRefused) fenceRefused('fence-retry', error)
      validationRefused = false
      lastError = error
      schedule(backoff)
      backoff = getRetryDelay(
        {
          maxAttempts: 1,
          backoff: { initialMs: backoff, multiplier: 2, maxMs: 15_000, jitter: false },
        },
        2,
      )
    },
    cancelRetry,
    retryNow: () => {
      if (disposed) return
      checkAuthority()
      timer?.cancel()
      timer = undefined
      nextRetryAt = null
      backoff = 100
      fenceRetry = false
      if (waiting) void run()
    },
    detail: () =>
      current === undefined || (!waiting && !stalled)
        ? null
        : {
            kind: 'pending-app-drain',
            key: { ...current.key },
            transition: current.transition,
            path: current.path,
            fromEpoch: current.fromEpoch,
            toEpoch: current.toEpoch,
            evicted: [...current.evicted],
            attempts,
            nextRetryAt,
            lastError,
            topics: set
              .open()
              .filter((obligation) => !progress.get(obligationKey(obligation))?.exempted)
              .map((obligation) => {
                const item = progress.get(obligationKey(obligation))
                return {
                  protocol: obligation.protocol,
                  topicID: obligation.topicID,
                  segmentAnchorEpoch: obligation.segmentAnchorEpoch,
                  after: item?.frontier ?? null,
                  targetHead: item?.targetHead ?? null,
                  reason: !observing()
                    ? observationReason()
                    : item?.reason === 'budget'
                      ? 'fetching'
                      : (item?.reason ?? 'fetching'),
                }
              }),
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
      releaseHold()
      for (const listener of [...authorityListeners]) listener('cancelled')
      authorityListeners.clear()
      timer?.cancel()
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
