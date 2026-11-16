import type { StoredMessage } from '@kumiai/hub-protocol'
import { onAbort, ScheduledTimeout } from '@sozai/async'

import type { AdmissionContext, CoverageToken, EvictionReport } from './admission.js'
import { APP_PULL_DEADLINE_MS, type AppLane, type DrainAuthority } from './app-lane.js'
import type { GroupCrypto } from './crypto.js'
import {
  createObligationSet,
  enumerateObligations,
  type Occurrence,
  obligationKey,
} from './drain-obligations.js'
import { createDrainReservation } from './drain-reservation.js'
import { runDrainAttempt } from './drain-traversal.js'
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
  context(): AdmissionContext
  yielded(report: EvictionReport): void
  retryNow(): void
  detail(): PendingAppDrain | null
  onSettled(listener: () => void): () => void
  onAuthorityChanged(listener: (authority: DrainAuthority | 'cancelled') => void): () => void
  dispose(): void
}

type Progress = {
  prefixUnknown: boolean
  frontier: string | null
  complete: boolean
  reason: PendingAppDrain['topics'][number]['reason'] | 'budget'
  targetHead: string | null
}
export function createDrainCoordinator(params: {
  mux: HubMux
  lane: Pick<AppLane, 'retentionDrain' | 'heldFrames'>
  crypto: GroupCrypto
  relevantProtocols: Set<string>
  initialised: Promise<void>
  now: () => number
  openOnce?: OpenOnceInventory
}): DrainCoordinator {
  const { mux, lane, crypto } = params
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
  const progress = new Map<string, Progress>()
  const settled = new Set<string>()
  const listeners = new Set<() => void>()
  const authorityListeners = new Set<(authority: DrainAuthority | 'cancelled') => void>()
  let authority: DrainAuthority | undefined
  const checkAuthority = () => {
    const next = view.authority()
    if (next === authority) return
    authority = next
    for (const listener of [...authorityListeners]) listener(next)
  }
  const health = () => mux.observationHealth() + observerFailures
  const observing = () => mux.observing() && !failed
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
    if (settled.has(id)) return
    // Cancelled predecessor requests can fulfil after this peer and its crypto facade close.
    if (disposed) {
      holder.add({ topicID: topicID, logPosition: position, bytes: bytes })
      return
    }
    try {
      occurrence.epoch = crypto.frameEpoch(bytes)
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
      frameEpoch: crypto.frameEpoch,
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
    attempts = 0
    lastError = undefined
    fenceRetry = false
    backoff = 100
    resnapshot()
  }
  const covered = () => [...progress.values()].every((item) => item.complete)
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
    let madeProgress = false
    attempts++
    try {
      if (view.authority() === 'closed') {
        release()
        waiting = false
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
      if (!observing()) {
        reason('observation-lost')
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
            item.targetHead = page.head
            return page
          },
          classify: (message) => {
            if (disposed || current !== selected || view.authority() === 'closed') return 'skip'
            const epoch = crypto.frameEpoch(message.payload)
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
              !observing() ||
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
        if (disposed || current !== selected || view.authority() === 'closed') return
        if (!observing()) {
          reason('observation-lost')
          return
        }
        if (view.authority() === 'held') {
          reason('held')
          return
        }
        item.prefixUnknown ||= result.prefixUnknown
        if ('frontier' in result) {
          item.frontier = result.frontier
          madeProgress ||= result.frontier !== frontier
        }
        if (view.authority() === 'unreadable') item.reason = 'source-unreadable'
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
      if (covered()) {
        fenceRetry = false
        waiting = false
        reservation.close()
        if (madeProgress) backoff = 100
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
        if (delay !== 0) backoff = Math.min(backoff * 2, 15_000)
      }
    }
  }
  const context: AdmissionContext = {
    admit: (report) => {
      select(report)
      resnapshot()
      if (!observing()) {
        reason('observation-lost')
        return null
      }
      if (view.authority() === 'unreadable' && set.open().length > 0) {
        reason('source-unreadable')
        return null
      }
      if (view.authority() === 'held') {
        reason('held')
        return null
      }
      if (view.authority() === 'closed' || !covered()) return null
      admitted = { ...report, key: { ...report.key } }
      return {
        basis: 'coverage',
        transition: report.transition,
        key: { ...report.key },
        lifecycleGeneration: report.lifecycleGeneration,
        version: set.version(),
        observationHealth: health(),
        durable: { writeVersion: 0, retainedIngress: holder.version() },
      }
    },
    validate: (token: CoverageToken) => {
      if (!observing() || token.observationHealth !== health()) {
        reason('observation-lost')
        return false
      }
      if (token.durable.retainedIngress !== holder.version()) {
        reason('fence-retry')
        fenceRetry = true
        lastError = new Error('App drain fence invalidated by durable ingress change')
        return false
      }
      if (token.version !== set.version()) {
        reason('fence-retry')
        fenceRetry = true
        lastError = new Error('App drain fence invalidated by occurrence change')
        return false
      }
      return (
        token.basis === 'coverage' &&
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
  return {
    context: () => context,
    yielded: (report) => {
      if (disposed) return
      select(report)
      waiting = true
      if (timer === undefined) void run()
    },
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
      current === undefined || !waiting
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
            topics: set.open().map((obligation) => {
              const item = progress.get(obligationKey(obligation))
              return {
                protocol: obligation.protocol,
                topicID: obligation.topicID,
                segmentAnchorEpoch: obligation.segmentAnchorEpoch,
                after: item?.frontier ?? null,
                targetHead: item?.targetHead ?? null,
                reason: !observing()
                  ? 'observation-lost'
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
