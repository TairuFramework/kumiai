import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { sha256 } from '@noble/hashes/sha2.js'
import { createKeyedQueue, getRetryDelay } from '@sozai/async'
import { fromUTF, toB64U, toUTF } from '@sozai/codec'

import type { Anchor } from './anchor.js'
import { decodeAppAAD, encodeAppAAD } from './app-aad.js'
import type { AppBatchBinding } from './app-batch.js'
import {
  type AppCompletionCoverage,
  type AppCompletionCoverageSource,
  bindAppCompletionCoverage,
} from './app-completion-coverage.js'
import type { AppCursorStore, AppWindowPruned } from './app-cursor.js'
import { decodeAppEventPlaintext, RETAINED_EPOCHS_MAX } from './app-frame.js'
import { createMonotoneClock } from './clock.js'
import type { SafetyHold } from './control/safety.js'
import type { GroupKey } from './control/types.js'
import {
  AppFrameStorageError,
  type GroupCrypto,
  type GroupUnwrapResult,
  isAppFrameStorageError,
  isFrameAhead,
  type OpenAppInput,
  type OpenAppResult,
  type PendingAppFrame,
  type PreOpenAppFrameRef,
} from './crypto.js'
import {
  asLogPosition,
  assertLogPosition,
  compareLogPositions,
  InvalidLogPositionError,
  type LogPosition,
} from './cursor.js'
import type { DeliverySegment, DeliveryWalk } from './delivery-walk.js'
import type { Obligation, ObligationSegment, Occurrence } from './drain-obligations.js'
import { GroupSafetyHeldError, PeerDisposedError } from './errors.js'
import type { GroupTransaction, HandlerCompletion } from './handler-completion.js'
import { type BusHandlerMaps, groupHandlerMetadata } from './handlers.js'
import { notifyHost } from './host-notice.js'
import { APP_OUTSTANDING_FETCHES_MAX, AppFetchBusyError, type HubMux } from './hub-mux.js'
import { createLocalDeliveryAdapter } from './local-delivery-adapter.js'
import { normaliseOpenedAppHandler, type OpenedAppHandler } from './opened-delivery.js'
import { retentionOf } from './protocol.js'
import {
  createDeliveryExecutor,
  createFinishChanges,
  DeliveryAttemptStopped,
  type DeliveryExecutor,
} from './record-delivery-executor.js'
import {
  createRecordDeliveryOwner,
  type DeliveryDiscoveryEvent,
  type DeliveryEvent,
  type DeliveryScope,
  type RecordDeliveryOwner,
} from './record-delivery-owner.js'
import { protocolTopic } from './topic.js'

export { APP_OUTSTANDING_FETCHES_MAX } from './hub-mux.js'

const APP_FETCH_LIMIT = 100
const APP_CONTINUATION_BACKOFF_MS = 100
// Retry quiet backlogs within a second while bounding pulls that only consume refused frames.
const APP_CONTINUATION_BACKOFF_MAX_MS = 1_000
export const APP_PREPARATION_MAX_PASSES = 8
export const APP_PULL_MAX_PAGES = 4
export const APP_PULL_MAX_BYTES = 4 * 1024 * 1024
export const APP_PULL_DEADLINE_MS = 10_000
export const APP_BUFFER_MAX_FRAMES = 1_000
export const APP_STAGED_MAX_FRAMES = 1_000
export const APP_PRUNED_NOTICES_MAX = 64
export const APP_FUTURE_EPOCH_WINDOW = 2
export const APP_FUTURE_HOLD_MS = 30_000

/** The position outlives sealed bytes until the cursor can pass a run of done frames. */
export type AppFrame = {
  protocol: string
  position: LogPosition
  caughtUpAt?: number
  ref?: PreOpenAppFrameRef
  sealed:
    | { state: 'sealed'; bytes: Uint8Array }
    | { state: 'pending'; id: string }
    | { state: 'done' }
}

export type AppDeliveryStalled = {
  groupID: string
  protocol: string
  topicID: string
  position: string
  error: Error
  reason?: 'unknown-protocol' | 'future-epoch' | 'missing-log' | 'delivery-failed'
}

export type AppDeliveryResumed = Omit<AppDeliveryStalled, 'error'> & {
  settlement?: 'resumed' | 'expired'
}

/** A durable pending frame's id: bound to its topic and exact ciphertext. */
export function frameID(topicID: string, bytes: Uint8Array): string {
  const topic = fromUTF(topicID)
  const input = new Uint8Array(4 + topic.length + bytes.length)
  new DataView(input.buffer).setUint32(0, topic.length, false)
  input.set(topic, 4)
  input.set(bytes, 4 + topic.length)
  return toB64U(sha256(input))
}

/** Durable progress, transport paging token, and highest accepted fetched position, per topic. */
type AppCursor = {
  topicID: string
  protocol: string
  anchorEpoch: number
  position: LogPosition | null
  fetched: LogPosition | null
  accepted: LogPosition | null
}

type PullTopic = {
  name: string
  topicID: string
  fetched: LogPosition | null
  position: LogPosition | null
  generation: number
  limit: number
}

type ReportPrunedWindowParams = {
  name: string
  topicID: string
  cursor: LogPosition
  oldest: string | null
}

export type AppLaneParams<TTx extends GroupTransaction = GroupTransaction> = {
  completion: HandlerCompletion<TTx>
  batch?: AppBatchBinding
  /** Shared with the retention drain coordinator. */
  deliveryWalk: DeliveryWalk
  skipOwnFrames?: boolean
  drainAuthority?: () => DrainAuthority
  openedHandler?: OpenedAppHandler<TTx>
  mux: HubMux
  crypto: GroupCrypto
  localDID: string
  protocols: Record<string, ProtocolDefinition>
  /**
   * The host's app event handlers, per protocol, as the delivery worker calls them — the same adaptation
   * the live bus server is built from, so a drained frame and a pushed one reach the host by the
   * same door.
   */
  eventHandlers: Map<string, BusHandlerMaps['events']>
  deliveryOwner?: RecordDeliveryOwner
  deliveryExecutor?: DeliveryExecutor
  claimOpened?: (record: PendingAppFrame, fn: () => Promise<void>) => Promise<boolean>
  openedFailureSignal?: AbortSignal
  /** App-log retention the hub is asked to hold on every topic this lane pulls, in seconds. */
  retentionSeconds: number
  appCursorStore?: AppCursorStore | undefined
  onAppWindowPruned?: ((event: AppWindowPruned) => void | Promise<void>) | undefined
  onAppDeliveryStalled?: ((event: AppDeliveryStalled) => void) | undefined
  onAppDeliveryResumed?: ((event: AppDeliveryResumed) => void) | undefined
  /** Queue live intake outside the caller's frame; preparation drives selected turns directly. */
  scheduleDelivery?: ((start: () => void) => void) | undefined
  /** Run autonomous drains outside the caller's commit queue. */
  scheduleDrain?: (drain: () => Promise<void>) => Promise<void>
  /** No applicable unapplied commit through the observed head. Direct lanes default to true. */
  commitLaneCaughtUp?: () => boolean
  /** The last authenticated epoch applied by the commit lane. */
  appliedEpoch: () => number
  /** Changes when new commit work invalidates a caught-up observation. */
  commitWorkVersion?: () => number
  /** Local monotone milliseconds. Defaults to clamped wall time. */
  now?: () => number
  /** Current safety hold. Defaults to null. */
  safetyHold?: () => SafetyHold
  /** Latch a held refusal. Defaults to a no-op. */
  onSafetyHeld?: (reason: NonNullable<SafetyHold>) => void
  /** Topic derivation reads the anchor that belongs to each segment. */
  anchor: () => Anchor
  departing?: () => Array<{ anchor: Anchor; departedAt: number }>
  /** The group's commit topic, or `undefined` before the control lanes are up. */
  groupID: () => string | undefined
  groupKey: GroupKey
  abandonFrame?: (frame: { frameID: string; topicID: string; position: string }) => Promise<void>
}

export type HeldAppFrame = {
  protocol: string
  topicID: string
  position: string
  bytes: Uint8Array
  /** Null keeps sealed bytes whose segment identity is in doubt. */
  segment: number | null
}

export type DrainAuthority = 'open' | 'held' | 'unreadable' | 'closed'
export type RetentionDrainLane = {
  /** Coverage may inspect the delivery walk, but may never advance its traversal. */
  walk: Pick<DeliveryWalk, 'frontier' | 'version'>
  segments(): Array<ObligationSegment>
  frontier(obligation: Obligation): Promise<string | null>
  authority(): DrainAuthority
  stage(obligation: Obligation, occurrence: Occurrence): Promise<'staged' | 'settled'>
}

export type AppLane = {
  deliveryOwner: RecordDeliveryOwner
  deliveryExecutor: DeliveryExecutor
  completionCoverage: AppCompletionCoverageSource
  subscribeFinishChanges(listener: () => void): () => void
  deliverSaved(record: PendingAppFrame): Promise<void>
  owns(record: PendingAppFrame): boolean
  isRestored(record: PendingAppFrame): boolean
  eligible(record: PendingAppFrame): boolean
  retentionDrain(): RetentionDrainLane
  deliveryWalk: () => DeliveryWalk
  /** Saved segments outside the active anchor window, including records awaiting completion. */
  stagedOnlySegments: () => Array<{ incarnation: number; anchorEpoch: number; topicID: string }>
  heldFrames: () => Array<HeldAppFrame>
  /**
   * Deliver buffered frames at current or retained epochs, leaving future frames buffered.
   */
  deliver: () => Promise<void>
  /** Join retained opens and feasible fetch continuations before later live crypto. Never waits handlers. */
  openRetained: () => Promise<void>
  /** Request a drain without waiting; an active drain coalesces requests into one rerun. */
  kick: () => void
  dropFrame: (topicID: string, position: string) => Promise<void>
  /** Wake queued delivery for a topic, or every topic, without waiting for completion. */
  retryDelivery: (topicID?: string) => void
  /** Record a log-class frame the live lane was pushed, at the moment it arrives. */
  note: (name: string, topicID: string, message: StoredMessage, failure: unknown) => void
  /** Clear in-memory lanes for recovery resync; durable cursors and pending records survive. */
  reset: () => void
  /** Opened records awaiting the delivery worker. */
  pendingRecords: () => Array<PendingAppFrame>
  /** Restore durable records before the first retained pull. */
  restore: (records: Array<PendingAppFrame>) => Promise<void>
  /** Await all retained handlers and durable record completions. */
  idle: () => Promise<void>
  /** Await all restored plaintext handlers and their durable completions. */
  completeOpened: () => Promise<void>
  joinOpenedOwnership: () => Promise<void>
  transferOpened: () => Promise<void>
  /** Stop pulls and opens. Unproven source closure preserves delivery-walk ordering. */
  stopOpening: (options?: { committed?: boolean; handoff?: boolean }) => void
  /** Deliver eligible saved records in bounded passes; failures and unfinished work remain pending. */
  prepareOpenedDrain: () => Promise<{ remaining: number }>
  handoffOpened: () => Promise<void>
  acknowledgeOpened: (id: string) => Promise<void>
  /** Stop admitting cursor work from cold completion notices. */
  releaseOpened: () => void
  /** Stop queued retries and prevent new handler calls. */
  dispose: () => void
}

/**
 * Take one frame into the buffer at its place in the log, or reconcile it with the copy already
 * there. The ONE way a frame enters the buffer, from either deliverer.
 *
 * A POSITION IS TAKEN ONCE. In durable mode, pending and completed occurrences survive duplicates.
 * Without durable delivery, a live done observation still wins as before.
 *
 * Kept in log order by insertion, not append, since the two deliverers do not arrive in one order:
 * a pull runs from behind the live stream and returns frames the pushes already brought.
 */
function takeAppFrame(frames: Array<AppFrame>, incoming: AppFrame, durable: boolean): void {
  let index = frames.length
  while (
    index > 0 &&
    compareLogPositions((frames[index - 1] as AppFrame).position, incoming.position) > 0
  )
    index -= 1
  const existing = index > 0 ? (frames[index - 1] as AppFrame) : undefined
  if (existing?.position === incoming.position) {
    if (!durable) {
      if (incoming.sealed.state === 'done') existing.sealed = incoming.sealed
      return
    }
    if (existing.sealed.state === 'pending' || existing.sealed.state === 'done') return
    if (incoming.sealed.state === 'pending') {
      existing.sealed = incoming.sealed
    }
    return
  }
  frames.splice(index, 0, incoming)
}

/**
 * The peer's app lane: the retained-frame buffer, the durable read position over it, and the two
 * deliverers that fill it — the live push and the segment pull.
 *
 * Held apart from the peer because everything here is reached through ONE mutex and nothing
 * outside it may touch the buffer. That rule was a comment when this state sat in the peer's own
 * closure; here it is the module boundary.
 */
export function createAppLane<TTx extends GroupTransaction = GroupTransaction>(
  params: AppLaneParams<TTx>,
): AppLane {
  for (const key of [params.groupKey, params.batch?.key]) {
    if (
      key !== undefined &&
      (key.groupID !== params.completion.key.groupID ||
        key.incarnation !== params.completion.key.incarnation)
    )
      throw new TypeError('App lane coordination key mismatch')
  }
  if (params.crypto.pending != null && params.openedHandler === undefined)
    throw new TypeError('Durable app lane requires opened handler')
  const openedHandler =
    params.openedHandler === undefined
      ? undefined
      : normaliseOpenedAppHandler({
          deliver: params.openedHandler,
          completion: params.completion,
          openedDeliveryContext: params.openedHandler.openedDeliveryContext,
        })
  const {
    mux,
    crypto,
    localDID,
    protocols,
    eventHandlers: appEventHandlers,
    retentionSeconds,
    appCursorStore,
    onAppWindowPruned,
    onAppDeliveryStalled,
    onAppDeliveryResumed,
    scheduleDelivery = (start) => start(),
    scheduleDrain = (drain) => drain(),
    safetyHold = () => null,
    commitLaneCaughtUp = () => true,
    commitWorkVersion = () => 0,
    now = createMonotoneClock(),
    onSafetyHeld = () => {},
    anchor,
    departing = () => [],
    groupID,
  } = params

  /**
   * Retained app frames per topic, in log order. A segment is the run of
   * epochs between two roster changes — exactly the run one app topic spans — so it is pulled once
   * (below) and dispensed epoch by epoch as the commit walk passes through it.
   */
  let segment = new Map<string, Array<AppFrame>>()
  const deliveryWalk = params.deliveryWalk
  let segmentGeneration = 0
  let openCancellation = new AbortController()
  const pendingRecords: Array<PendingAppFrame> = []
  const restoredIDs = new Set<string>()
  const fixedWalkExemptIDs = new Set<string>()
  const pendingByID = new Map<string, PendingAppFrame>()
  const pendingByTopic = new Map<string, Set<PendingAppFrame>>()
  const addPendingRecord = (record: PendingAppFrame): void => {
    deliveryOwner.register(record)
    pendingByID.set(record.frame.id, record)
    pendingRecords.push(record)
    let records = pendingByTopic.get(record.frame.topicID)
    if (records === undefined) {
      records = new Set()
      pendingByTopic.set(record.frame.topicID, records)
    }
    records.add(record)
  }
  const removePendingRecord = (record: PendingAppFrame): void => {
    const index = pendingRecords.findIndex((item) => item.frame.id === record.frame.id)
    if (index !== -1) {
      const [pending] = pendingRecords.splice(index, 1)
      const records = pendingByTopic.get(record.frame.topicID)
      if (pending !== undefined) records?.delete(pending)
      if (records?.size === 0) pendingByTopic.delete(record.frame.topicID)
    }
    pendingByID.delete(record.frame.id)
    restoredIDs.delete(record.frame.id)
    fixedWalkExemptIDs.delete(record.frame.id)
  }
  const isWalkExemptRestoredPlaintext = (record: PendingAppFrame): boolean => {
    // User ruling 2026-11-14: delivered while halted, exempt from the walk.
    const hold = safetyHold()
    return (
      restoredIDs.has(record.frame.id) &&
      (hold === 'fork-halted' || hold === 'recovery-unavailable')
    )
  }
  const isWalkExempt = (record: PendingAppFrame): boolean =>
    fixedWalkExemptIDs.has(record.frame.id) || isWalkExemptRestoredPlaintext(record)
  // Buffer resets must not reopen consumed frames whose saved records still need reloading.
  const openedFrameIDs = new Set<string>()
  const finishingRecords = new Set<Promise<void>>()
  const deliveringRecords = new Set<Promise<unknown>>()
  const bodyProtocols = new WeakMap<Promise<unknown>, string>()
  const deliveryOwner = params.deliveryOwner ?? createRecordDeliveryOwner(params.groupKey)
  const finishChanges = createFinishChanges(0)
  const finishListeners = new Set<() => void>()
  const pendingOwnerNotices: Array<() => void> = []
  const publishFinishChanges = () => {
    finishChanges.changed()
    for (const listener of [...finishListeners]) listener()
  }
  let deliveryHandedOff = false
  let openedReleased = false
  const pulls = new Map<AbortController, number>()
  const reportedPruned = new Map<string, Set<string>>()
  const blockingFrames = new Map<string, AppDeliveryResumed>()
  let disposed = false
  let openedOnly = false
  let plaintextOnly = false
  let futureTimer: ReturnType<typeof setTimeout> | undefined
  let futureDeadline: number | undefined
  let retryScheduled = false
  let retryRequested = false
  let retryTimer: ReturnType<typeof setTimeout> | undefined
  let retryBackoff = 1000
  let continuationTimer: ReturnType<typeof setTimeout> | undefined
  let continuationBackoff = APP_CONTINUATION_BACKOFF_MS
  const scheduleContinuation = (progress = false): void => {
    if (disposed || safetyHold() !== null) return
    if (progress) {
      continuationBackoff = APP_CONTINUATION_BACKOFF_MS
      if (continuationTimer != null) clearTimeout(continuationTimer)
      continuationTimer = undefined
    }
    if (continuationTimer != null) return
    const delay = progress ? 0 : continuationBackoff
    if (!progress) {
      continuationBackoff = getRetryDelay(
        {
          maxAttempts: 1,
          backoff: {
            initialMs: continuationBackoff,
            multiplier: 2,
            maxMs: APP_CONTINUATION_BACKOFF_MAX_MS,
            jitter: false,
          },
        },
        2,
      )
    }
    // Every autonomous continuation yields, even when hub promises settle synchronously.
    continuationTimer = setTimeout(() => {
      continuationTimer = undefined
      kick(false, false)
    }, delay)
  }
  const busyTopics = new Set<string>()
  let cancelBusyRetry: (() => void) | undefined
  const caughtUpTimes = new Map<AppFrame, number>()
  const applyCaughtUpTimes = (): void => {
    for (const [frame, time] of caughtUpTimes) {
      frame.caughtUpAt = Math.min(frame.caughtUpAt ?? time, time)
    }
    caughtUpTimes.clear()
  }
  const reportedUnknown = new Map<string, AppDeliveryResumed>()
  let pendingNotices: Array<() => void> | undefined
  const notifyAppHost = <T>(callback: ((event: T) => void) | undefined, event: T): void => {
    if (callback == null) return
    // A notice queued behind an in-flight save is dropped if the lane is disposed meanwhile.
    const notify = () => {
      if (!disposed) notifyHost(callback, event)
    }
    if (pendingNotices == null) notify()
    else pendingNotices.push(notify)
  }
  const blockingKey = (topicID: string, position: string, id: string): string =>
    `${topicID}\u0000${position}\u0000${id}`
  const resumeBlocked = (topicID: string, position: string, id?: string): void => {
    if (disposed) return
    const prefix = `${topicID}\u0000${position}\u0000`
    for (const [key, event] of blockingFrames) {
      if (id == null ? !key.startsWith(prefix) : key !== blockingKey(topicID, position, id))
        continue
      blockingFrames.delete(key)
      notifyAppHost(onAppDeliveryResumed, { ...event, settlement: 'resumed' })
    }
  }
  const resumeUnknown = (record: PendingAppFrame): void => {
    const event = reportedUnknown.get(record.frame.id)
    if (event == null || disposed) return
    reportedUnknown.delete(record.frame.id)
    notifyAppHost(onAppDeliveryResumed, { ...event, settlement: 'resumed' })
  }
  const reportBlocked = (
    protocol: string,
    topicID: string,
    position: string,
    id: string,
    error: Error,
    reason?: AppDeliveryStalled['reason'],
  ): void => {
    const key = blockingKey(topicID, position, id)
    if (disposed || onAppDeliveryStalled == null || blockingFrames.has(key)) return
    const group = groupID()
    if (group == null) return
    const event = {
      groupID: group,
      protocol,
      topicID,
      position,
      ...(reason == null ? {} : { reason }),
    }
    blockingFrames.set(key, event)
    notifyAppHost(onAppDeliveryStalled, { ...event, error })
  }
  const reportUnknown = (record: PendingAppFrame): void => {
    if (
      disposed ||
      onAppDeliveryStalled == null ||
      protocols[record.frame.protocol] != null ||
      reportedUnknown.has(record.frame.id)
    )
      return
    const group = groupID()
    if (group == null) return
    const event: AppDeliveryResumed = {
      groupID: group,
      protocol: record.frame.protocol,
      topicID: record.frame.topicID,
      position: record.frame.position,
      reason: 'unknown-protocol',
    }
    reportedUnknown.set(record.frame.id, event)
    notifyAppHost(onAppDeliveryStalled, {
      ...event,
      error: new Error(`unknown app protocol: ${record.frame.protocol}`),
    })
  }

  /** Read positions per topic. See {@link AppCursor}. */
  let cursors = new Map<string, AppCursor>()

  /**
   * Log-class app frames the LIVE lane was pushed and the buffer has not taken in yet, per
   * topic.
   *
   * Staged rather than written straight into {@link segment}: the push arrives on the mux's own
   * drain loop, outside every lane operation, and writing there would splice the array
   * {@link deliver} is midway through iterating and awaiting inside. Everything that touches the
   * buffer goes through {@link runAppLane} instead; this is the hand-off.
   *
   * The topic travels with the frame because a rotation can land between push and merge, and a
   * position in the segment just left means nothing in the one moved to.
   */
  let staged = new Map<string, Array<{ topicID: string; frame: AppFrame }>>()

  /** App topics whose retention this segment has already been asked for. See {@link pull}. */
  let retained = new Set<string>()

  let coverage = new Map<string, AppCompletionCoverage>()
  const completedIDs = new Set<string>()
  const provenThrough = new Map<string, string>()
  const refreshCoverage = (): void => {
    const next = new Map<string, AppCompletionCoverage>()
    for (const [topicID, cursor] of cursors) {
      const frames = segment.get(topicID) ?? []
      const proven = provenThrough.get(topicID)
      if (
        proven != null &&
        (cursor.position == null || compareLogPositions(cursor.position, proven) < 0)
      ) {
        cursor.position = asLogPosition(proven)
        deliveryWalk.register(
          {
            ...params.groupKey,
            topicID,
            protocol: cursor.protocol,
            anchorEpoch: cursor.anchorEpoch,
          },
          proven,
        )
        while (frames[0] != null && compareLogPositions(frames[0].position, proven) <= 0) {
          const frame = frames.shift()
          if (frame?.ref != null) completedIDs.delete(frame.ref.id)
        }
        if (bufferBlockedTopics.delete(topicID)) scheduleContinuation()
      }
      const prefix: AppCompletionCoverage['prefix'] = []
      for (const frame of frames) {
        if (frame.sealed.state === 'sealed' || frame.ref === undefined) break
        if (frame.sealed.state === 'pending' && completedIDs.has(frame.sealed.id))
          frame.sealed = { state: 'done' }
        prefix.push({
          frame: { ...frame.ref },
          state: completedIDs.has(frame.ref.id)
            ? 'completed'
            : frame.sealed.state === 'pending'
              ? 'pending'
              : 'dead',
        })
      }
      if (prefix.length > 0)
        next.set(topicID, {
          key: { ...params.groupKey },
          topicID,
          generation: segmentGeneration,
          previous: cursor.position,
          through: prefix.at(-1)?.frame.position ?? null,
          prefix,
        })
    }
    const before = JSON.stringify([...coverage.values()])
    coverage = next
    if (before !== JSON.stringify([...next.values()])) publishFinishChanges()
  }
  let projectionActive = true
  const completionCoverage: AppCompletionCoverageSource = {
    // Completion may own the group gate. Capture must never wait for the app mutex.
    capture: () =>
      [...coverage.values()].map((item) => ({
        ...item,
        key: { ...item.key },
        prefix: item.prefix.map((member) => ({
          frame: { ...member.frame },
          state: completedIDs.has(member.frame.id) ? 'completed' : member.state,
        })),
      })),
    current: (item) =>
      projectionActive &&
      !openedReleased &&
      item.generation === segmentGeneration &&
      coverage.get(item.topicID)?.previous === item.previous,
    committed: (ids, consumed) => {
      if (params.deliveryOwner === undefined) {
        const debts = ids.flatMap((id) => {
          const record = deliveryOwner.record(id)
          return record
            ? [
                {
                  key: params.groupKey,
                  id,
                  topicID: record.frame.topicID,
                  record,
                  coverage: [],
                  sourceGeneration: null,
                },
              ]
            : []
        })
        deliveryOwner.completionCommitted(
          { key: params.groupKey, ids, writeVersion: deliveryOwner.version() },
          debts,
        )
      }
      const completed = new Set(ids)
      // A held occurrence can hide completed successors from cursor coverage.
      for (const frames of segment.values()) {
        for (const frame of frames) {
          if (frame.ref !== undefined && completed.has(frame.ref.id)) completedIDs.add(frame.ref.id)
        }
      }
      for (const item of consumed) {
        if (item.generation !== segmentGeneration || item.through === null) continue
        provenThrough.set(item.topicID, item.through)
        const live = coverage.get(item.topicID)
        if (live !== undefined)
          coverage.set(item.topicID, {
            ...live,
            previous: item.through,
            prefix: live.prefix.filter(
              (member) => compareLogPositions(member.frame.position, item.through as string) > 0,
            ),
          })
      }
      publishFinishChanges()
      void runAppLane(async () => {
        for (const record of [...pendingRecords]) {
          if (!completed.has(record.frame.id) && !completedIDs.has(record.frame.id)) continue
          removePendingRecord(record)
          resumeBlocked(record.frame.topicID, record.frame.position, record.frame.id)
          resumeUnknown(record)
        }
        if (params.deliveryOwner === undefined)
          for (const protocol of deliveryOwner.protocols())
            if (deliveryOwner.activeIDs(protocol, 'finishing').length > 0)
              requestFinishing(protocol)
      })
    },
  }
  let coverageBinding =
    params.deliveryOwner === undefined
      ? bindAppCompletionCoverage(params.completion, completionCoverage)
      : undefined

  /**
   * The app lane's own mutex: everything that reads or writes {@link segment} and {@link cursors}
   * runs through here, one task at a time.
   *
   * NOT the peer's commit mutex: that one resets the journal-replay flag on entry, so a cursor
   * write taking it would wrongly tell the next pull the journal had not been replayed. And it
   * must not be reentrant, since this lane is reached both from inside a commit walk and from the
   * mux's push loop — the buffer is an ordered array {@link deliver} iterates and awaits inside,
   * and a push splicing it mid-iteration would step over frames.
   */
  let tail: Promise<void> = Promise.resolve()
  const runAppLane = <T>(fn: () => Promise<T>): Promise<T> => {
    const op = tail.then(async () => {
      const notices: Array<() => void> = []
      pendingNotices = notices
      try {
        return await fn()
      } finally {
        refreshCoverage()
        if (!disposed && groupID() !== undefined)
          for (const notify of pendingOwnerNotices.splice(0)) notify()
        // State and cursor writes settle before observers can re-enter this lane.
        // A reentrant reset can append more notices to this batch.
        for (let index = 0; index < notices.length; index++) notices[index]?.()
        pendingNotices = undefined
      }
    })
    tail = op.then(
      () => {},
      () => {},
    )
    return op
  }

  /** Tell the host once when a fetch with a cursor confirms unread frames were removed. */
  const reportPrunedWindow = (report: ReportPrunedWindowParams): void => {
    const { name, topicID, cursor, oldest } = report
    const group = groupID()
    if (onAppWindowPruned == null || group == null) return
    let positions = reportedPruned.get(topicID)
    if (positions == null) {
      positions = new Set()
      reportedPruned.set(topicID, positions)
    }
    if (positions.has(cursor)) return
    positions.add(cursor)
    if (positions.size > APP_PRUNED_NOTICES_MAX) {
      const oldest = positions.values().next().value
      if (oldest != null) positions.delete(oldest)
    }
    notifyAppHost(onAppWindowPruned, { groupID: group, protocol: name, cursor, oldest })
  }

  /**
   * The buffer for one topic and its positions, created on first use.
   *
   * Lazy because the LIVE lane can reach the buffer before any drain does — a peer that is online
   * and has walked no commit still has to keep a read position over what it was pushed — so the
   * durable cursor cannot be something only a pull establishes.
   */
  const laneFor = async (
    identity: DeliverySegment,
  ): Promise<{ frames: Array<AppFrame>; cursor: AppCursor } | undefined> => {
    const generation = segmentGeneration
    const { topicID, protocol: name, anchorEpoch } = identity
    let frames = segment.get(topicID)
    if (frames == null) {
      frames = []
      segment.set(topicID, frames)
    }
    let cursor = cursors.get(topicID)
    if (cursor == null) {
      const stored = (await appCursorStore?.load(topicID)) ?? null
      if (generation !== segmentGeneration) return
      cursor = {
        topicID,
        protocol: name,
        anchorEpoch,
        position: stored != null ? asLogPosition(stored) : null,
        fetched: null,
        accepted: stored != null ? asLogPosition(stored) : null,
      }
      cursors.set(topicID, cursor)
      deliveryWalk.register(identity, cursor.position)
    }
    return { frames, cursor }
  }

  const expireTopic = (topicID: string): void => {
    reportedPruned.delete(topicID)
    // Staged-only topics keep their cursor and proven prefix until durable completion.
    if ([...(pendingByTopic.get(topicID) ?? [])].some((record) => !isWalkExempt(record))) return
    for (const frame of segment.get(topicID) ?? []) caughtUpTimes.delete(frame)
    for (const push of staged.get(topicID) ?? []) caughtUpTimes.delete(push.frame)
    segment.delete(topicID)
    cursors.delete(topicID)
    deliveryWalk.forget(topicID)
    coverage.delete(topicID)
    provenThrough.delete(topicID)
    staged.delete(topicID)
    retained.delete(topicID)
    busyTopics.delete(topicID)
    bufferBlockedTopics.delete(topicID)
    for (const [key, event] of blockingFrames) {
      if (!key.startsWith(`${topicID}\u0000`)) continue
      // Opened records survive topic expiry and settle when durable delivery completes.
      if (
        pendingRecords.some(
          (record) =>
            blockingKey(record.frame.topicID, record.frame.position, record.frame.id) === key,
        )
      )
        continue
      blockingFrames.delete(key)
      notifyAppHost(onAppDeliveryResumed, { ...event, settlement: 'expired' })
    }
  }

  const activeAnchors = (): Array<Anchor> => [
    ...departing()
      .filter(({ departedAt }) => params.appliedEpoch() - departedAt < RETAINED_EPOCHS_MAX)
      .map(({ anchor }) => anchor),
    anchor(),
  ]

  const activeTopics = (): Map<string, { identity: DeliverySegment }> => {
    const topics = new Map<string, { identity: DeliverySegment }>()
    for (const at of activeAnchors()) {
      for (const protocol of Object.keys(protocols)) {
        const topicID = protocolTopic({ secret: at.secret, epoch: at.epoch, protocol })
        topics.set(topicID, {
          identity: { ...params.groupKey, topicID, protocol, anchorEpoch: at.epoch },
        })
      }
    }
    return topics
  }

  const deliverySegments = (includeEligibleStaged = false): Array<DeliverySegment> => {
    const identities = activeTopics()
    // Active topics need no scan of their saved backlog on ingress or completion.
    for (const [topicID, records] of pendingByTopic) {
      if (identities.has(topicID)) continue
      for (const record of records) {
        if (isWalkExempt(record) || (!includeEligibleStaged && deliveryWalk.eligible(record)))
          continue
        const { groupID, incarnation, protocol, segment } = record.frame
        identities.set(topicID, {
          identity: { groupID, incarnation, topicID, protocol, anchorEpoch: segment },
        })
        break
      }
    }
    return [...identities.values()].map(({ identity }) => identity)
  }
  const registerDeliverySegments = (): void => {
    for (const identity of deliverySegments(true)) deliveryWalk.register(identity)
  }
  const traverseDelivery = (topicID: string, position: string): void => {
    const retained = new Set<string>()
    for (const frame of segment.get(topicID) ?? []) {
      if (frame.sealed.state === 'sealed')
        retained.add(frame.ref?.id ?? frameID(topicID, frame.sealed.bytes))
    }
    deliveryWalk.traversed(topicID, position, retained)
  }
  const observeDelivery = (message: StoredMessage, via: 'push' | 'fetch'): void => {
    if (crypto.pending == null || openedOnly || disposed) return
    const position = via === 'push' ? message.logPosition : message.sequenceID
    try {
      assertLogPosition(position)
    } catch {
      return
    }
    registerDeliverySegments()
    const id = frameID(message.topicID, message.payload)
    if (
      deliveryOwner.isSettled(id) ||
      openedFrameIDs.has(id) ||
      pendingByID.has(id) ||
      completedIDs.has(id) ||
      (segment.get(message.topicID) ?? []).some(
        (frame) => frame.ref?.id === id && frame.sealed.state !== 'sealed',
      )
    )
      return
    const completed = cursors.get(message.topicID)?.position
    if (completed != null && compareLogPositions(position, completed) <= 0) return
    deliveryWalk.observe(message.topicID, position, id)
  }
  registerDeliverySegments()
  const stopObservingDelivery =
    crypto.pending == null ? undefined : mux.observeIngress(observeDelivery)

  const expireTopics = (): void => {
    const active = new Set(deliverySegments().map((identity) => identity.topicID))
    for (const topicID of new Set([
      ...segment.keys(),
      ...staged.keys(),
      ...reportedPruned.keys(),
      ...deliveryWalk.topics(),
    ])) {
      if (!active.has(topicID)) expireTopic(topicID)
    }
  }

  const bufferBlockedTopics = new Set<string>()
  const pageDrains = new Set<Promise<unknown>>()
  /** Snapshot and merge under the app mutex. Hub I/O holds no lane reservation. */
  const activePulls = new Set<Promise<boolean>>()
  const pullOnce = async (
    onlyTopics?: Set<string>,
    onReady?: (opening: Promise<boolean>) => void,
  ): Promise<boolean> => {
    if (disposed || openedOnly || safetyHold() !== null) return false
    const controller = new AbortController()
    const { signal } = controller
    pulls.set(controller, anchor().epoch)
    let deadline: number | undefined
    let continuation = false
    let timedOut = false
    const timeout = () => {
      timedOut = true
      controller.abort()
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    const stopped = (): boolean => {
      if (deadline != null && Date.now() >= deadline) timeout()
      return disposed || openedOnly || signal.aborted || safetyHold() !== null
    }
    let bytes = 0
    const readyDrains: Array<Promise<unknown>> = []
    try {
      const topics = await runAppLane(async () => {
        expireTopics()
        registerDeliverySegments()
        const topics: Array<PullTopic> = []
        for (const identity of deliverySegments()) {
          const { protocol: name } = identity
          if (stopped()) break
          const generation = segmentGeneration
          const lane = await laneFor(identity)
          if (lane == null || generation !== segmentGeneration || stopped()) break
          const { frames, cursor } = lane
          const { topicID } = cursor
          if (!retained.has(topicID)) {
            retained.add(topicID)
            mux.retainTopic(topicID, { retention: retentionSeconds })
          }
          for (const push of staged.get(topicID) ?? []) {
            if (
              push.topicID === topicID &&
              frames.length < APP_BUFFER_MAX_FRAMES &&
              (cursor.position == null ||
                compareLogPositions(push.frame.position, cursor.position) > 0)
            ) {
              takeAppFrame(frames, push.frame, crypto.pending != null)
            }
          }
          staged.delete(topicID)
          topics.push({
            name,
            topicID,
            fetched: cursor.fetched ?? cursor.position,
            position: cursor.position,
            generation,
            limit: Math.min(APP_FETCH_LIMIT, APP_BUFFER_MAX_FRAMES - frames.length),
          })
        }
        return topics
      })
      const queue = topics
        .filter((topic) => onlyTopics == null || onlyTopics.has(topic.topicID))
        .map((topic) => ({ topic, pages: 0 }))
      const fetchNext = async (): Promise<void> => {
        while (queue.length > 0) {
          const item = queue.shift()
          if (item == null) return
          const { topic, pages } = item
          if (stopped() || bytes >= APP_PULL_MAX_BYTES) {
            if (bytes >= APP_PULL_MAX_BYTES) continuation = true
            return
          }
          if (topic.limit === 0) {
            bufferBlockedTopics.add(topic.topicID)
            continue
          }
          if (deadline == null) {
            deadline = Date.now() + APP_PULL_DEADLINE_MS
            timer = setTimeout(timeout, APP_PULL_DEADLINE_MS)
          }
          let result: HubFetchTopicResult
          try {
            result = await mux.fetchTopic({
              topicID: topic.topicID,
              ...(topic.fetched != null ? { after: topic.fetched } : {}),
              limit: topic.limit,
              onLimit: (limit) => {
                topic.limit = limit
              },
              signal,
            })
          } catch (error) {
            if (signal.aborted) return
            if (error instanceof AppFetchBusyError) {
              if (topic.generation === segmentGeneration) retryBusyPull(topic.topicID)
              continue
            }
            if (error instanceof InvalidLogPositionError) continue
            throw error
          }
          const next = await runAppLane(async () => {
            if (stopped() || topic.generation !== segmentGeneration) return
            expireTopics()
            const cursor = cursors.get(topic.topicID)
            const frames = segment.get(topic.topicID)
            if (
              cursor?.topicID !== topic.topicID ||
              frames == null ||
              (cursor.fetched ?? cursor.position) !== topic.fetched ||
              cursor.position !== topic.position
            )
              return
            if (topic.fetched != null && result.gap) {
              reportPrunedWindow({
                name: topic.name,
                topicID: topic.topicID,
                cursor: topic.fetched,
                oldest: result.oldest,
              })
            }
            const messages = result.messages
              .slice()
              .sort((a, b) => compareLogPositions(a.sequenceID, b.sequenceID))
            for (const message of messages) {
              if (stopped() || frames.length >= APP_BUFFER_MAX_FRAMES) break
              const position = asLogPosition(message.sequenceID)
              if (cursor.accepted != null && compareLogPositions(position, cursor.accepted) <= 0) {
                const fetched = cursor.fetched ?? cursor.position
                if (fetched == null || compareLogPositions(position, fetched) > 0)
                  cursor.fetched = position
                traverseDelivery(topic.topicID, position)
                continue
              }
              // A frame larger than an entire fresh budget cannot be legitimate.
              const oversized = bytes === 0 && message.payload.byteLength > APP_PULL_MAX_BYTES
              if (!oversized && bytes + message.payload.byteLength > APP_PULL_MAX_BYTES) {
                continuation = true
                return
              }
              if (!oversized) bytes += message.payload.byteLength
              const fetched = cursor.fetched ?? cursor.position
              if (fetched == null || compareLogPositions(position, fetched) > 0) {
                cursor.fetched = position
              }
              // Frozen sources must authenticate self hints before counting bytes as processed.
              const own =
                params.skipOwnFrames !== false && normalizeDID(message.senderDID) === localDID
              const restored = oversized
                ? undefined
                : pendingRecords.find(
                    (record) =>
                      record.frame.protocol === topic.name &&
                      record.frame.topicID === topic.topicID &&
                      record.frame.position === position &&
                      record.frame.id === frameID(topic.topicID, message.payload),
                  )
              takeAppFrame(
                frames,
                {
                  protocol: topic.name,
                  position,
                  ref: {
                    ...params.groupKey,
                    id: frameID(topic.topicID, message.payload),
                    topicID: topic.topicID,
                    protocol: topic.name,
                    segment: cursor.anchorEpoch,
                    position,
                  },
                  ...(commitLaneCaughtUp() ? { caughtUpAt: now() } : {}),
                  sealed:
                    restored != null
                      ? { state: 'pending', id: restored.frame.id }
                      : oversized || own
                        ? { state: 'done' }
                        : { state: 'sealed', bytes: message.payload },
                },
                crypto.pending != null,
              )
              cursor.accepted = position
              traverseDelivery(topic.topicID, position)
              if (restored != null || oversized || own)
                deliveryWalk.settled(topic.topicID, frameID(topic.topicID, message.payload))
            }
            let highest: string | null = null
            if (result.messages.length === 0) {
              if (result.gap) highest = result.head
              // A reset hub asserts an empty prefix through locally saved positions too.
              for (const record of pendingByTopic.get(topic.topicID) ?? []) {
                if (
                  !isWalkExempt(record) &&
                  (result.head === null ||
                    compareLogPositions(result.head, record.frame.position) < 0)
                ) {
                  reportBlocked(
                    record.frame.protocol,
                    topic.topicID,
                    record.frame.position,
                    record.frame.id,
                    new Error('Hub has no log for saved record; delivering from saved plaintext'),
                    'missing-log',
                  )
                  if (highest === null || compareLogPositions(record.frame.position, highest) > 0)
                    highest = record.frame.position
                }
              }
            }
            if (highest !== null) traverseDelivery(topic.topicID, highest)
            deliveryWalk.fetched(topic.topicID, result.head)
            return {
              ...topic,
              fetched: cursor.fetched ?? cursor.position,
              position: cursor.position,
              limit: Math.min(APP_FETCH_LIMIT, APP_BUFFER_MAX_FRAMES - frames.length),
            }
          })
          if (params.batch !== undefined && next !== undefined && result.messages.length !== 0) {
            // A sibling fetch may remain unresolved after this source is locally ready.
            const opening = drain()
            onReady?.(opening)
            readyDrains.push(opening)
            pageDrains.add(opening)
            void opening.then(
              () => pageDrains.delete(opening),
              () => {
                pageDrains.delete(opening)
                if (!disposed && retryTimer == null)
                  retryTimer = setTimeout(() => {
                    retryTimer = undefined
                    retryDelivery()
                  }, retryBackoff)
              },
            )
          }
          if (
            next != null &&
            result.messages.length >= topic.limit &&
            next.fetched !== topic.fetched
          ) {
            if (next.limit === 0) bufferBlockedTopics.add(topic.topicID)
            if (pages + 1 >= APP_PULL_MAX_PAGES || next.limit === 0) continuation = true
            else {
              // Requeue one page at a time so busy topics cannot overtake unvisited topics.
              queue.push({ topic: next, pages: pages + 1 })
            }
          }
        }
      }
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(APP_OUTSTANDING_FETCHES_MAX, topics.length) }, fetchNext),
      )
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
      const opened = await Promise.allSettled(readyDrains)
      const openFailure = opened.find((result) => result.status === 'rejected')
      if (openFailure?.status === 'rejected') throw openFailure.reason
      return continuation || timedOut
    } finally {
      clearTimeout(timer)
      pulls.delete(controller)
    }
  }

  const pull = (
    onlyTopics?: Set<string>,
    onReady?: (opening: Promise<boolean>) => void,
  ): Promise<boolean> => {
    const work = pullOnce(onlyTopics, onReady)
    activePulls.add(work)
    void work.then(
      () => activePulls.delete(work),
      () => activePulls.delete(work),
    )
    return work
  }

  // Unregistered adapters own durable proof. This prefix is deliberately volatile.
  const advanceCursor = (topicID: string, frames: Array<AppFrame>): void => {
    if (
      params.deliveryOwner !== undefined ||
      coverageBinding !== undefined ||
      segment.get(topicID) !== frames
    )
      return
    const cursor = cursors.get(topicID)
    if (cursor == null) return
    let passed = 0
    let position: LogPosition | null = null
    while (passed < frames.length && (frames[passed] as AppFrame).sealed.state === 'done') {
      position = (frames[passed] as AppFrame).position
      passed++
    }
    if (position == null || position === cursor.position) return
    cursor.position = position
    deliveryWalk.register(
      { ...params.groupKey, topicID, protocol: cursor.protocol, anchorEpoch: cursor.anchorEpoch },
      position,
    )
    if (cursor.accepted == null || compareLogPositions(position, cursor.accepted) > 0)
      cursor.accepted = position
    for (const frame of frames.splice(0, passed)) {
      if (frame.ref !== undefined) completedIDs.delete(frame.ref.id)
    }
    if (bufferBlockedTopics.delete(topicID)) scheduleContinuation()
  }

  const orderedRecords = (name: string): Array<PendingAppFrame> =>
    pendingRecords
      .filter((record) => record.frame.protocol === name)
      .sort(
        (a, b) =>
          a.frame.incarnation - b.frame.incarnation ||
          a.frame.segment - b.frame.segment ||
          compareLogPositions(a.frame.position, b.frame.position),
      )

  const blockedByEarlierSealed = (record: PendingAppFrame): boolean => {
    if (!isWalkExempt(record) && !deliveryWalk.eligible(record)) return true
    for (const [topicID, cursor] of cursors) {
      if (cursor.protocol !== record.frame.protocol) continue
      if (
        (segment.get(topicID) ?? []).some(
          (frame) =>
            frame.sealed.state === 'sealed' &&
            (cursor.anchorEpoch < record.frame.segment ||
              (topicID === record.frame.topicID &&
                compareLogPositions(frame.position, record.frame.position) < 0)),
        )
      )
        return true
    }
    return false
  }

  const finishRecord = async (record: PendingAppFrame, advance = true): Promise<void> => {
    // The supplied completion promise has already proved row removal.
    await runAppLane(async () => {
      const buffered = segment
        .get(record.frame.topicID)
        ?.find((frame) => frame.position === record.frame.position)
      if (buffered !== undefined) completedIDs.add(record.frame.id)
      removePendingRecord(record)
      resumeUnknown(record)
      resumeBlocked(record.frame.topicID, record.frame.position, record.frame.id)
      if (buffered?.sealed.state === 'pending' && buffered.sealed.id === record.frame.id)
        buffered.sealed = { state: 'done' }
      const frames = segment.get(record.frame.topicID)
      if (frames !== undefined) await advanceCursor(record.frame.topicID, frames)
    })
    if (advance) await coverageBinding?.advance()
    await runAppLane(async () => {
      if (!disposed && !deliveryHandedOff && !openedOnly) expireTopics()
    })
  }

  const appLaneClaims = createKeyedQueue<string>()
  const pending = crypto.pending
  const localAdapter =
    params.deliveryExecutor !== undefined || pending === undefined
      ? undefined
      : createLocalDeliveryAdapter({
          key: params.groupKey,
          pending,
          completion: params.completion,
          deliver: (record) => deliverSaved(record),
          completedByDeliver: true,
          isActive: () => !disposed,
          claim:
            params.claimOpened === undefined
              ? undefined
              : (protocol, work) =>
                  appLaneClaims.run(protocol, async () => {
                    const record = orderedRecords(protocol)[0]
                    if (!record) return work()
                    let result: Awaited<ReturnType<typeof work>> | undefined
                    let invoked = false
                    await params.claimOpened?.(record, async () => {
                      invoked = true
                      result = await work()
                    })
                    if (!invoked) {
                      if (
                        (await pending.list()).some((saved) => saved.frame.id === record.frame.id)
                      )
                        throw new Error('Claim refused while record remains pending')
                      return work()
                    }
                    return result as Awaited<ReturnType<typeof work>>
                  }),
          finish: async (debt, pendingAbsent) => {
            // Reuse the executor's authoritative post-dispatch read for this immutable ID.
            // Direct callers without absence evidence still require a durable read.
            if (
              !pendingAbsent &&
              (await pending.list()).some((record) => record.frame.id === debt.id)
            )
              throw new Error('Delivery record remains pending')
            await finishRecord(debt.record)
            return { kind: 'settled' }
          },
          finishChanges,
          writeVersion: () => deliveryOwner.version(),
          failureSignal: params.openedFailureSignal,
        })
  const emptyClaims = createKeyedQueue<string>()
  const deliveryExecutor =
    params.deliveryExecutor ??
    createDeliveryExecutor({
      owner: deliveryOwner,
      adapter: localAdapter ?? {
        snapshot: async (protocol, _known, read) => ({
          protocol,
          read,
          writeVersion: read,
          pending: [],
          absent: [],
        }),
        claim: (protocol, work) => emptyClaims.run(protocol, work),
        deliver: async () => {},
        finish: async () => ({ kind: 'settled' }),
        finishRevision: finishChanges.current,
        waitForFinishChange: finishChanges.wait,
      },
      now,
      retry: {
        dispatchInitialMs: 1000,
        dispatchMaxMs: 60_000,
        finishInitialMs: 100,
        finishMaxMs: 15_000,
      },
    })
  const owns = (record: PendingAppFrame) =>
    pendingByID.has(record.frame.id) || openedFrameIDs.has(record.frame.id)
  const admissions = new Map<string, { version: number; ids: Set<string> }>()
  const eligible = (record: PendingAppFrame) =>
    !disposed &&
    protocols[record.frame.protocol] !== undefined &&
    owns(record) &&
    (deliveryHandedOff ||
      plaintextOnly ||
      (admissions.get(record.frame.protocol)?.ids.has(record.frame.id) === true &&
        !blockedByEarlierSealed(record) &&
        (admissions.get(record.frame.protocol)?.version === deliveryWalk.version() ||
          orderedRecords(record.frame.protocol)[0]?.frame.id === record.frame.id)))
  const deliverSaved = (record: PendingAppFrame): Promise<void> => {
    if (!openedHandler) return Promise.reject(new TypeError('Opened handler required'))
    // Track source-body ownership before executor/claim wrappers: cleanup observes body exit,
    // independent of the number of await layers around protocol-claim release.
    let body: Promise<void>
    try {
      body = openedHandler.deliver(record)
    } catch (error) {
      body = Promise.reject(error)
    }
    // The executor still receives the stop; source drainage joins the rolled-back body cleanly.
    const owned = body.catch((error: unknown) => {
      if (
        disposed &&
        error instanceof DeliveryAttemptStopped &&
        error.names(record.frame, deliveryExecutor.generation)
      )
        return
      throw error
    })
    bodyProtocols.set(owned, record.frame.protocol)
    deliveringRecords.add(owned)
    void owned
      .finally(() => {
        deliveringRecords.delete(owned)
      })
      .catch(() => {})
    return body
  }
  const pendingStarts = new Map<string, ReturnType<typeof setTimeout>>()
  const requestFinishing = (protocol: string): void => {
    if (disposed) return
    deliveryExecutor.request(protocol, () =>
      orderedRecords(protocol).map((record) => ({
        id: record.frame.id,
        eligible: () => eligible(record),
      })),
    )
    deliveryExecutor.retryNow(protocol)
  }
  const requestWorker = (name: string): boolean => {
    if (disposed || deliveryHandedOff || crypto.pending === undefined) return false
    const selected = orderedRecords(name).filter(
      (record) => plaintextOnly || !blockedByEarlierSealed(record),
    )
    // Do not start discovery for a parked, unproven live selection. Existing finishing
    // debt still gets a turn, including when its row no longer has a volatile index.
    if (
      selected.length === 0 &&
      !deliveryOwner.activeIDs(name).some((id) => {
        const work = deliveryOwner.status(id)?.lifecycle
        return work?.kind === 'active' && work.phase === 'finishing'
      })
    )
      return false
    admissions.set(name, {
      version: deliveryWalk.version(),
      ids: new Set(selected.map((record) => record.frame.id)),
    })
    publishFinishChanges()
    const request = () =>
      deliveryExecutor.request(name, () =>
        selected.map((record) => ({ id: record.frame.id, eligible: () => eligible(record) })),
      )
    // Intake already schedules this callback; executor.request queues its own asynchronous turn.
    request()
    return true
  }
  const cancelWorkerStarts = (): void => {
    for (const timer of pendingStarts.values()) clearTimeout(timer)
    pendingStarts.clear()
  }
  const scheduleWorker = (name: string, immediate = false): boolean => {
    if (disposed || deliveryHandedOff || crypto.pending === undefined) return false
    if (immediate) {
      const timer = pendingStarts.get(name)
      if (timer !== undefined) clearTimeout(timer)
      pendingStarts.delete(name)
      return requestWorker(name)
    }
    // Preserve the live intake yield. Claims, retry backoff and finishing belong to the executor.
    if (!pendingStarts.has(name))
      pendingStarts.set(
        name,
        setTimeout(() => {
          pendingStarts.delete(name)
          requestWorker(name)
        }, 0),
      )
    return true
  }
  const prepareOpenedDrain = async (): Promise<{ remaining: number }> => {
    for (let pass = 0; pass < APP_PREPARATION_MAX_PASSES; pass++) {
      await runAppLane(async () => {})
      const before = pendingRecords.map((record) => record.frame.id).join('\0')
      const names = new Set([
        ...pendingRecords.map((record) => record.frame.protocol),
        ...deliveryOwner.protocols(),
      ])
      const healthy = (name: string) => deliveryOwner.failure(name) === null
      const requested = [...names].filter((name) => healthy(name) && scheduleWorker(name, true))
      // Join selected turns and admitted bodies, never unrelated discovery or retry lifetime.
      const turns = Promise.allSettled(requested.map((name) => deliveryExecutor.joinTurn(name)))
      const scope = deliveryOwner.scope(
        requested.flatMap((name) => deliveryOwner.activeIDs(name)),
        requested,
      )
      deliveryOwner.seal(scope)
      const health = deliveryOwner.join(scope)
      await Promise.race([turns, health]).catch(() => {})
      await Promise.allSettled(
        [...deliveringRecords, ...finishingRecords].filter((body) => {
          const protocol = bodyProtocols.get(body)
          return protocol === undefined || healthy(protocol)
        }),
      )
      await runAppLane(async () => {})
      if (before === pendingRecords.map((record) => record.frame.id).join('\0')) break
    }
    return { remaining: pendingRecords.length }
  }
  const projectOwnerNotice = (event: DeliveryEvent) => {
    const record = event.record
    if (event.change === 'settled') {
      void runAppLane(async () => {
        removePendingRecord(record)
      })
    }
    if (disposed || event.change === 'settled') return
    const address = groupID()
    if (address === undefined) {
      // Owner keys identify storage; host notices use the peer's initialized group address.
      pendingOwnerNotices.push(() => projectOwnerNotice(event))
      return
    }
    const base = {
      groupID: address,
      protocol: record.frame.protocol,
      topicID: record.frame.topicID,
      position: record.frame.position,
    }
    if (event.change === 'stalled' || event.change === 'updated') {
      const value = event.failure?.error
      notifyAppHost(
        onAppDeliveryStalled,
        Object.freeze({
          ...base,
          reason: 'delivery-failed' as const,
          error:
            value instanceof Error ? value : new Error('App delivery failed', { cause: value }),
        }),
      )
    } else if (event.change === 'resumed')
      notifyAppHost(
        onAppDeliveryResumed,
        Object.freeze({ ...base, settlement: 'resumed' as const }),
      )
  }
  const projectDiscovery = (event: DeliveryDiscoveryEvent) => {
    if (disposed || !event.record || (event.change === 'resumed' && event.recordFailure)) return
    const address = groupID()
    if (address === undefined) {
      pendingOwnerNotices.push(() => projectDiscovery(event))
      return
    }
    const record = event.record
    const base = {
      groupID: address,
      protocol: record.frame.protocol,
      topicID: record.frame.topicID,
      position: record.frame.position,
    }
    if (event.failure !== null) {
      const error = event.failure.error
      notifyAppHost(
        onAppDeliveryStalled,
        Object.freeze({
          ...base,
          reason: 'delivery-failed' as const,
          error:
            error instanceof Error ? error : new Error('App delivery failed', { cause: error }),
        }),
      )
    } else
      notifyAppHost(
        onAppDeliveryResumed,
        Object.freeze({ ...base, settlement: 'resumed' as const }),
      )
  }
  let replaying = true
  const queued: Array<() => void> = []
  const ownerObservation = deliveryOwner.subscribe((event) => {
    if (replaying) queued.push(() => projectOwnerNotice(event))
    else projectOwnerNotice(event)
  })
  const discoveryObservation = deliveryOwner.subscribeDiscovery((event) => {
    if (replaying) queued.push(() => projectDiscovery(event))
    else projectDiscovery(event)
  })
  for (const record of ownerObservation.snapshot.records) {
    if (record.lifecycle.kind !== 'active') continue
    if (record.lifecycle.failure !== null)
      projectOwnerNotice({
        revision: record.revision,
        id: record.id,
        record: record.record,
        change: 'stalled',
        failure: record.lifecycle.failure,
      })
    else {
      const failure = ownerObservation.snapshot.discovery.find(
        (d) => d.protocol === record.record.frame.protocol,
      )?.failure
      if (failure)
        projectDiscovery({
          revision: ownerObservation.snapshot.revision,
          protocol: record.record.frame.protocol,
          record: record.record,
          change: 'stalled',
          failure: { ...failure, fingerprint: '' },
        })
    }
  }
  while (queued.length > 0) queued.shift()?.()
  replaying = false
  const retryDelivery = (topicID?: string): void => {
    if (disposed) return
    publishFinishChanges()
    if (openedOnly) {
      for (const name of new Set(pendingRecords.map((record) => record.frame.protocol)))
        scheduleWorker(name)
      return
    }
    const frames = [...segment.values()].flat()
    for (const pushes of staged.values()) for (const push of pushes) frames.push(push.frame)
    const retryFrames = frames.filter((frame) => frame.sealed.state !== 'pending')
    // Preserve transitions even when a drain is already queued or awaiting a refetch.
    if (commitLaneCaughtUp()) {
      const time = now()
      for (const frame of retryFrames) {
        if (!caughtUpTimes.has(frame)) caughtUpTimes.set(frame, time)
      }
    }
    if (safetyHold() === null && retryFrames.length > 0) retryRequested = true
    if (!retryScheduled && retryRequested && safetyHold() === null) {
      retryScheduled = true
      retryRequested = false
      if (retryTimer != null) clearTimeout(retryTimer)
      retryTimer = undefined
      const generation = segmentGeneration
      void scheduleDrain(async () => {
        if (generation === segmentGeneration && !disposed) await deliver(generation)
      }).then(
        () => {
          retryScheduled = false
          retryBackoff = 1000
          if (retryRequested) retryDelivery()
        },
        () => {
          retryScheduled = false
          if (disposed || safetyHold() !== null) return
          if (generation !== segmentGeneration) {
            if (retryRequested) retryDelivery()
            return
          }
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            retryDelivery()
          }, retryBackoff)
          retryBackoff = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: retryBackoff, multiplier: 2, maxMs: 60_000, jitter: false },
            },
            2,
          )
        },
      )
    }
    const names = new Set([
      ...deliveryOwner.protocols(),
      ...pendingRecords.map((record) => record.frame.protocol),
    ])
    for (const name of names) {
      if (
        topicID != null &&
        cursors.get(topicID)?.protocol !== name &&
        !pendingRecords.some(
          (record) => record.frame.protocol === name && record.frame.topicID === topicID,
        )
      )
        continue
      deliveryExecutor.retryNow(name)
      scheduleWorker(name)
    }
  }

  /**
   * Take the staged pushes into the buffer and move the durable cursor over them, off the back of
   * live traffic alone — a peer that is online and walks no commit still has to keep its position,
   * or a group quiet on the commit lane and busy on the app lane re-delivers its whole backlog on
   * the next restart.
   *
   * Opening and delivery run in a separate drain. Crypto serialises each MLS mutation.
   *
   * Coalesced through snapshot, fetch and merge, with one rerun for mid-pull pushes.
   */
  let syncScheduled = false
  let syncRequested = false
  const scheduleSync = (): void => {
    if (disposed || safetyHold() !== null) return
    syncRequested = true
    if (syncScheduled) return
    syncScheduled = true
    syncRequested = false
    void (crypto.pending == null ? legacyDrain.then(() => pull()) : pull())
      .then(() =>
        runAppLane(async () => {
          if (safetyHold() !== null || disposed) return
          for (const [name, frames] of segment) await advanceCursor(name, frames)
        }),
      )
      .then(() => coverageBinding?.advance())
      .finally(() => {
        syncScheduled = false
        if (syncRequested) scheduleSync()
      })
      .catch(() => {
        // A hub that would not answer leaves the cursor where it is and the frames staged or
        // buffered; the next push, or the next drain, asks again.
      })
  }

  /**
   * Record a log-class frame the LIVE lane was pushed, once the live open of it settles.
   *
   * THE OTHER DELIVERER TAKING THE SAME READ POSITION: before the push carried its own log
   * position there was nothing for the live path to write down, so the cursor sat behind every
   * frame an online peer had already been given and every re-pull read them all back.
   *
   * WHAT IS RECORDED IS DONE-NESS, NOT DELIVERY — the same thing here, since the transport that
   * carries this frame to the host unwraps with the same handle. The open's own outcome decides,
   * never the epoch hint:
   *
   * - OPENED, or refused at the handle's epoch: the live lane's one chance, taken — DONE.
   * - Refused as AHEAD ({@link FrameEpochError}): its bytes are kept for the drain to deliver
   *   once the walk reaches that epoch.
   * - Refused as past, or unreadable: dead. MLS ratchets forward.
   *
   * A MAILBOX frame is skipped outright — nothing to advance over. The class travels with the push
   * because ephemeral and logged app traffic share one topic, and guessing from the topic would
   * move the cursor over frames the log does not contain.
   */
  const note = (name: string, topicID: string, message: StoredMessage, failure: unknown): void => {
    if (openedOnly) return
    if (failure instanceof GroupSafetyHeldError) {
      onSafetyHeld(failure.reason)
      return
    }
    if (safetyHold() !== null) return
    const position = message.logPosition
    if (position == null) return
    if (crypto.pending != null) {
      // Pushed positions are unauthenticated metadata. Only fetches may populate this buffer.
      scheduleSync()
      return
    }
    const ahead = isFrameAhead(failure)
    let pushes = staged.get(topicID)
    if (pushes == null) {
      pushes = []
      staged.set(topicID, pushes)
    }
    if (pushes.length >= APP_STAGED_MAX_FRAMES) return
    pushes.push({
      topicID,
      frame: {
        protocol: name,
        position: asLogPosition(position),
        ...(commitLaneCaughtUp() ? { caughtUpAt: now() } : {}),
        sealed: ahead ? { state: 'sealed', bytes: message.payload } : { state: 'done' },
      },
    })
    scheduleSync()
    if (ahead) retryDelivery()
  }

  const openingTurns = new Set<Promise<unknown>>()
  const reserved = new Set<AppFrame>()
  const reservedSources = new Set<AppCursor>()
  const drain = async (): Promise<boolean> => {
    let progress = false
    const generation = segmentGeneration
    const signal = openCancellation.signal
    const attempted = new Set<AppFrame>()
    let halted = false
    for (;;) {
      const sources = await runAppLane(async () => {
        if (disposed || openedOnly || generation !== segmentGeneration || safetyHold() !== null)
          return []
        applyCaughtUpTimes()
        expireTopics()
        const sources = []
        for (const cursor of [...cursors.values()].sort((a, b) => a.anchorEpoch - b.anchorEpoch)) {
          if (!appEventHandlers.has(cursor.protocol) && crypto.pending == null) continue
          // New arrivals must stay behind a turn's unconsumed suffix until it merges.
          if (reservedSources.has(cursor)) continue
          const frames = (segment.get(cursor.topicID) ?? []).filter(
            (frame) =>
              frame.sealed.state === 'sealed' && !reserved.has(frame) && !attempted.has(frame),
          )
          if (frames.length === 0) continue
          const inputs: Array<OpenAppInput> = []
          for (const frame of frames) {
            if (frame.sealed.state !== 'sealed') continue
            frame.ref = {
              ...params.groupKey,
              id: frameID(cursor.topicID, frame.sealed.bytes),
              topicID: cursor.topicID,
              protocol: cursor.protocol,
              segment: cursor.anchorEpoch,
              position: frame.position,
            }
            inputs.push({
              frame: { ...frame.ref },
              ciphertext: frame.sealed.bytes,
              expectedAAD: encodeAppAAD({ topicID: cursor.topicID, intent: 'log' }),
            })
            reserved.add(frame)
          }
          reservedSources.add(cursor)
          sources.push({ cursor, frames, inputs })
        }
        return sources
      })
      if (sources.length === 0) break
      // Advertise every ready source before awaiting any owned preparation.
      const turns = sources.map(async ({ cursor, frames, inputs }) => {
        const caughtUpBefore = commitLaneCaughtUp()
        const workVersion = commitWorkVersion()
        let opened: GroupUnwrapResult | undefined
        try {
          let results: Array<OpenAppResult>
          let consumed: number
          const batch = params.batch
          if (crypto.pending != null && batch !== undefined) {
            const result = await batch.scheduler.schedule({
              source: JSON.stringify(['kumiai/app-open/v1', cursor.topicID]),
              kind: 'open',
              signal,
              run: (budget) => batch.openReady(inputs, budget),
            })
            if (
              result.consumed < 1 ||
              result.consumed > inputs.length ||
              result.results.length !== result.consumed
            )
              throw new AppFrameStorageError('Invalid streaming open prefix')
            consumed = result.consumed
            results = result.results
          } else {
            // Portable adapters release the source after each singleton open.
            const input = inputs[0] as OpenAppInput
            consumed = 1
            try {
              const aad = crypto.frameAAD(input.ciphertext)
              const decoded = aad == null ? null : decodeAppAAD(aad)
              if (
                crypto.frameEpoch(input.ciphertext) == null ||
                ((crypto.pending != null || aad != null) &&
                  (decoded?.topicID !== cursor.topicID || decoded.intent !== 'log'))
              ) {
                throw new Error('Retained frame refuses metadata')
              }
              if (crypto.pending == null) {
                opened = await crypto.unwrap({
                  bytes: input.ciphertext,
                  expectedAAD: input.expectedAAD,
                })
                results = []
              } else {
                if (!openedFrameIDs.has(input.frame.id)) {
                  await crypto.unwrap({
                    bytes: input.ciphertext,
                    expectedAAD: input.expectedAAD,
                    frame: input.frame,
                  })
                  openedFrameIDs.add(input.frame.id)
                }
                let record: PendingAppFrame | undefined
                try {
                  record = (await crypto.pending.list()).find(
                    (saved) => saved.frame.id === input.frame.id,
                  )
                } catch (cause) {
                  throw new AppFrameStorageError('Failed to reload saved app frame', { cause })
                }
                if (record == null)
                  throw new AppFrameStorageError('Durable open has no saved app frame')
                openedFrameIDs.delete(input.frame.id)
                results = [{ kind: 'opened', record, handleEpoch: crypto.epoch() }]
              }
            } catch (error) {
              if (error instanceof GroupSafetyHeldError || isAppFrameStorageError(error))
                throw error
              results = [
                isFrameAhead(error)
                  ? {
                      kind: 'held',
                      frame: input.frame,
                      reason: 'future-epoch',
                      frameEpoch: error.frameEpoch,
                      handleEpoch: error.handleEpoch,
                    }
                  : {
                      kind: 'refused',
                      frame: input.frame,
                      reason: 'invalid-ciphertext',
                      keyConsumed: false,
                    },
              ]
            }
          }
          await runAppLane(async () => {
            // Proven plaintext survives a reset, while old suffixes never enter its new generation.
            for (const result of results) {
              if (result.kind !== 'held') {
                const ref = result.kind === 'opened' ? result.record.frame : result.frame
                deliveryWalk.settled(ref.topicID, ref.id)
              }
              if (
                result.kind === 'opened' &&
                !pendingRecords.some((record) => record.frame.id === result.record.frame.id)
              )
                addPendingRecord(result.record)
            }
            if (generation !== segmentGeneration) return
            for (let i = 0; i < consumed; i++) {
              const frame = frames[i] as AppFrame
              const input = inputs[i] as OpenAppInput
              attempted.add(frame)
              const result = results[i]
              if (result?.kind === 'held' && result.reason === 'future-epoch') {
                if (caughtUpBefore && commitLaneCaughtUp() && workVersion === commitWorkVersion()) {
                  frame.caughtUpAt ??= now()
                  const remaining = APP_FUTURE_HOLD_MS - (now() - frame.caughtUpAt)
                  if (
                    result.frameEpoch > result.handleEpoch + APP_FUTURE_EPOCH_WINDOW ||
                    remaining <= 0
                  ) {
                    frame.sealed = { state: 'done' }
                    resumeBlocked(cursor.topicID, frame.position, input.frame.id)
                    continue
                  }
                  const deadline = frame.caughtUpAt + APP_FUTURE_HOLD_MS
                  if (futureDeadline == null || deadline < futureDeadline) {
                    if (futureTimer != null) clearTimeout(futureTimer)
                    futureDeadline = deadline
                    futureTimer = setTimeout(() => {
                      futureTimer = undefined
                      futureDeadline = undefined
                      if (!disposed && safetyHold() === null && commitLaneCaughtUp())
                        retryDelivery()
                    }, remaining)
                  }
                }
                if (crypto.pending != null)
                  reportBlocked(
                    cursor.protocol,
                    cursor.topicID,
                    frame.position,
                    input.frame.id,
                    new Error(`frame claims future epoch ${result.frameEpoch}`),
                    'future-epoch',
                  )
                continue
              }
              if (opened !== undefined) continue
              frame.sealed =
                result?.kind === 'opened'
                  ? { state: 'pending', id: result.record.frame.id }
                  : { state: 'done' }
              if (result?.kind === 'opened') progress = true
              else resumeBlocked(cursor.topicID, frame.position, input.frame.id)
            }
          })
          if (opened !== undefined && generation === segmentGeneration) {
            const senderDID = normalizeDID(opened.senderDID)
            if (senderDID !== localDID) {
              let message: { payload?: { typ?: string; prc?: unknown; data?: unknown } } | undefined
              try {
                message = JSON.parse(toUTF(opened.payload))
              } catch {}
              const prc = message?.payload?.prc
              const protocol = protocols[cursor.protocol]
              if (
                message?.payload?.typ === 'event' &&
                typeof prc === 'string' &&
                protocol !== undefined &&
                retentionOf({ protocol, procedureName: prc }) === 'log'
              ) {
                progress = true
                try {
                  await appEventHandlers.get(cursor.protocol)?.emit(prc, {
                    data: message.payload.data ?? {},
                    senderDID,
                    ...groupHandlerMetadata({ epoch: opened.frameEpoch }, params.groupKey),
                  })
                } catch {}
              }
            }
          }
          if (opened !== undefined) {
            await runAppLane(async () => {
              if (generation === segmentGeneration && frames[0] !== undefined) {
                frames[0].sealed = { state: 'done' }
                resumeBlocked(cursor.topicID, frames[0].position, inputs[0]?.frame.id)
              }
            })
          }
        } catch (error) {
          if (error instanceof GroupSafetyHeldError) {
            halted = true
            onSafetyHeld(error.reason)
          } else {
            const input = inputs[0]
            if (input !== undefined && isAppFrameStorageError(error))
              reportBlocked(
                cursor.protocol,
                cursor.topicID,
                input.frame.position,
                input.frame.id,
                error,
              )
            throw error
          }
        } finally {
          await runAppLane(async () => {
            for (const frame of frames) reserved.delete(frame)
            reservedSources.delete(cursor)
          })
        }
      })
      for (const turn of turns) openingTurns.add(turn)
      const results = await Promise.allSettled(turns)
      for (const turn of turns) openingTurns.delete(turn)
      const failure = results.find((result) => result.status === 'rejected')
      if (
        failure?.status === 'rejected' &&
        generation === segmentGeneration &&
        !openedOnly &&
        !disposed
      )
        throw failure.reason
      if (halted || generation !== segmentGeneration || safetyHold() !== null) break
    }
    await runAppLane(async () => {
      for (const [topicID, frames] of segment) await advanceCursor(topicID, frames)
    })
    await coverageBinding?.advance()
    return progress
  }

  let legacyDrain: Promise<unknown> = Promise.resolve()
  let drainingEpoch: number | undefined
  const deliver = async (
    generation = segmentGeneration,
    onlyTopics?: Set<string>,
  ): Promise<{ continuation: boolean; progress: boolean }> => {
    try {
      const earlyDrains: Array<Promise<boolean>> = []
      const continuation = await pull(onlyTopics, (opening) => earlyDrains.push(opening))
      if (generation !== segmentGeneration || disposed || openedOnly)
        return { continuation: false, progress: false }
      drainingEpoch = anchor().epoch
      let progress: boolean
      try {
        if (earlyDrains.length !== 0) progress = (await Promise.all(earlyDrains)).some(Boolean)
        else if (crypto.pending != null) progress = await drain()
        else {
          const work = legacyDrain.then(drain)
          legacyDrain = work.catch(() => {})
          progress = await work
        }
      } finally {
        drainingEpoch = undefined
      }
      if (generation === segmentGeneration) {
        if (progress) continuationBackoff = APP_CONTINUATION_BACKOFF_MS
        if (continuation || (progress && continuationTimer != null)) {
          scheduleContinuation(progress)
        }
      }
      return { continuation, progress }
    } finally {
      if (generation === segmentGeneration && crypto.pending != null && !disposed) {
        for (const record of pendingRecords) reportUnknown(record)
        for (const name of new Set(pendingRecords.map((record) => record.frame.protocol))) {
          scheduleDelivery(() => scheduleWorker(name))
        }
      }
    }
  }

  const openingPauses = new Set<() => void>()
  const settleOpening = async (): Promise<void> => {
    while (activePulls.size !== 0 || pageDrains.size !== 0 || openingTurns.size !== 0) {
      await Promise.all([...activePulls, ...pageDrains, ...openingTurns])
    }
  }
  const openRetained = async (): Promise<void> => {
    let continuation: boolean
    do {
      await settleOpening()
      if (disposed || openedOnly || safetyHold() !== null) return
      const pass = await deliver()
      continuation = pass.continuation
      await settleOpening()
      if (disposed || openedOnly || safetyHold() !== null) return
      // A concurrent turn may have hidden its remaining suffix behind a source reservation.
      await drain()
      // Match autonomous pacing, including backoff for a hub flooding refused frames.
      if (continuation) {
        await new Promise<void>((resolve) => {
          const signal = openCancellation.signal
          const finish = () => {
            clearTimeout(timer)
            signal.removeEventListener('abort', finish)
            openingPauses.delete(finish)
            resolve()
          }
          const timer = setTimeout(finish, pass.progress ? 0 : continuationBackoff)
          openingPauses.add(finish)
          if (signal.aborted) finish()
          else signal.addEventListener('abort', finish, { once: true })
        })
      }
      // A full buffer or future frame never waits for a handler.
    } while (continuation)
  }

  let kickScheduled = false
  let kickRequested = false
  let kickAllTopics = false
  const kick = (onlyBusyTopics = false, externalWakeup = true): void => {
    if (disposed || safetyHold() !== null) return
    if (externalWakeup) {
      continuationBackoff = APP_CONTINUATION_BACKOFF_MS
      if (continuationTimer != null) clearTimeout(continuationTimer)
      continuationTimer = undefined
    }
    kickRequested = true
    if (!onlyBusyTopics) kickAllTopics = true
    if (kickScheduled) return
    kickScheduled = true
    kickRequested = false
    if (retryTimer != null) clearTimeout(retryTimer)
    retryTimer = undefined
    const generation = segmentGeneration
    // A capacity retry must not refetch successful topics while another slot stays occupied.
    const topics = kickAllTopics ? undefined : new Set(busyTopics)
    busyTopics.clear()
    kickAllTopics = false
    void Promise.resolve()
      .then(() =>
        scheduleDrain(async () => {
          await deliver(generation, topics)
        }),
      )
      .then(
        () => {
          kickScheduled = false
          retryBackoff = 1000
          if (kickRequested) kick(true)
        },
        () => {
          kickScheduled = false
          if (disposed || safetyHold() !== null) return
          if (kickRequested) {
            kick(true)
            return
          }
          retryTimer = setTimeout(() => {
            retryTimer = undefined
            kick()
          }, retryBackoff)
          retryBackoff = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: retryBackoff, multiplier: 2, maxMs: 60_000, jitter: false },
            },
            2,
          )
        },
      )
  }

  const retryBusyPull = (topicID: string): void => {
    if (disposed || safetyHold() !== null) return
    busyTopics.add(topicID)
    if (cancelBusyRetry != null) return
    cancelBusyRetry = mux.onAppFetchAvailable(() => {
      cancelBusyRetry?.()
      cancelBusyRetry = undefined
      kick(true)
    })
  }

  const restoreRecords = (records: Array<PendingAppFrame>): void => {
    for (const record of records) {
      deliveryOwner.register(record)
      openedFrameIDs.delete(record.frame.id)
      reportUnknown(record)
      if (!pendingRecords.some((item) => item.frame.id === record.frame.id)) {
        restoredIDs.add(record.frame.id)
        let exempt =
          !Object.hasOwn(protocols, record.frame.protocol) ||
          decodeAppEventPlaintext(record.payload) === null
        try {
          assertLogPosition(record.frame.position)
        } catch {
          exempt = true
        }
        if (exempt) fixedWalkExemptIDs.add(record.frame.id)
        addPendingRecord(record)
        if (!isWalkExempt(record)) {
          deliveryWalk.register({
            groupID: record.frame.groupID,
            incarnation: record.frame.incarnation,
            protocol: record.frame.protocol,
            topicID: record.frame.topicID,
            anchorEpoch: record.frame.segment,
          })
          deliveryWalk.observe(record.frame.topicID, record.frame.position, record.frame.id)
          deliveryWalk.settled(record.frame.topicID, record.frame.id)
        }
      }
      const buffered = segment
        .get(record.frame.topicID)
        ?.find((frame) => frame.position === record.frame.position)
      if (
        buffered?.sealed.state === 'sealed' &&
        frameID(record.frame.topicID, buffered.sealed.bytes) === record.frame.id
      ) {
        buffered.ref = { ...record.frame }
        buffered.sealed = { state: 'pending', id: record.frame.id }
      }
    }
    publishFinishChanges()
    pendingRecords.sort(
      (a, b) =>
        a.frame.segment - b.frame.segment ||
        compareLogPositions(a.frame.position, b.frame.position),
    )
  }

  const stopOpening = ({
    committed = false,
    handoff = false,
  }: {
    committed?: boolean
    handoff?: boolean
  } = {}): void => {
    openedOnly = true
    // Submission-time revocation can precede the terminal commit proof.
    if (committed || handoff) plaintextOnly = true
    openCancellation.abort(new Error('App lane opening stopped'))
    for (const controller of pulls.keys()) controller.abort()
    if (futureTimer != null) clearTimeout(futureTimer)
    if (retryTimer != null) clearTimeout(retryTimer)
    if (continuationTimer != null) clearTimeout(continuationTimer)
    retryDelivery()
  }

  let openingClosed: Promise<void> | undefined
  let terminalScope: DeliveryScope | undefined
  const closeOpening = (committed = true): Promise<void> => {
    stopOpening({ committed })
    if (openingClosed === undefined) {
      openingClosed = (async () => {
        await Promise.allSettled([...pageDrains])
        while (openingTurns.size > 0) await Promise.allSettled([...openingTurns])
        await runAppLane(async () => {})
      })()
    }
    return openingClosed
  }
  const joinOpenedOwnership = async (): Promise<void> => {
    // Registry detachment can join a live lane after its delivery generation fails.
    if (disposed) {
      await closeOpening(false)
      if (params.deliveryExecutor === undefined) deliveryExecutor.stopAdmission()
    }
    // Join protected bodies even when the registry owns their record failures.
    const roots = Promise.allSettled([...deliveringRecords, ...finishingRecords])
    if (params.deliveryExecutor === undefined)
      await deliveryExecutor.joinOwnership(deliveryExecutor.admitted())
    const results = await roots
    await runAppLane(async () => {})
    if (params.deliveryExecutor === undefined) {
      const failure = results.find((result) => result.status === 'rejected')
      if (failure?.status === 'rejected') throw failure.reason
    }
  }

  return {
    deliveryOwner,
    deliveryExecutor,
    completionCoverage,
    subscribeFinishChanges(listener) {
      finishListeners.add(listener)
      return () => {
        finishListeners.delete(listener)
      }
    },
    deliverSaved,
    owns,
    isRestored: (record) => restoredIDs.has(record.frame.id),
    eligible,
    retentionDrain: () => ({
      walk: { frontier: deliveryWalk.frontier, version: deliveryWalk.version },
      authority: () =>
        disposed || openedOnly
          ? 'closed'
          : safetyHold() !== null
            ? 'held'
            : (params.drainAuthority?.() ?? 'open'),
      segments: () => [
        ...departing().map(({ anchor, departedAt }) => ({
          anchorEpoch: anchor.epoch,
          departedAt,
          topics: new Map(
            Object.keys(protocols).map((protocol) => [
              protocol,
              protocolTopic({ ...anchor, protocol }),
            ]),
          ),
        })),
        {
          anchorEpoch: anchor().epoch,
          departedAt: null,
          topics: new Map(
            Object.keys(protocols).map((protocol) => [
              protocol,
              protocolTopic({ ...anchor(), protocol }),
            ]),
          ),
        },
      ],
      frontier: async (obligation) => (await appCursorStore?.load(obligation.topicID)) ?? null,
      stage: async (obligation, occurrence) => {
        if (
          disposed ||
          openedOnly ||
          safetyHold() !== null ||
          (params.drainAuthority?.() ?? 'open') !== 'open'
        )
          throw new Error('Drain staging is unavailable')
        if (crypto.pending === undefined)
          throw new Error('Drain staging requires durable pending storage')
        const id = frameID(occurrence.topicID, occurrence.bytes)
        if (
          deliveryOwner.isSettled(id) ||
          pendingByID.has(id) ||
          openedFrameIDs.has(id) ||
          completedIDs.has(id)
        )
          return 'settled'
        if (obligation.segmentAnchorEpoch === null) throw new Error('Drain segment is unknown')
        const input: OpenAppInput = {
          frame: {
            ...params.groupKey,
            id,
            topicID: occurrence.topicID,
            protocol: obligation.protocol,
            segment: obligation.segmentAnchorEpoch,
            position: occurrence.position,
          },
          ciphertext: occurrence.bytes,
          expectedAAD: encodeAppAAD({ topicID: occurrence.topicID, intent: 'log' }),
        }
        let record: PendingAppFrame | undefined
        try {
          record = (await crypto.pending.list()).find((saved) => saved.frame.id === id)
        } catch (cause) {
          throw new AppFrameStorageError('Failed to reload drain frame', { cause })
        }
        const batch = params.batch
        if (record === undefined && batch !== undefined) {
          const opened = await batch.scheduler.schedule({
            source: JSON.stringify(['kumiai/app-drain/v1', occurrence.topicID]),
            kind: 'open',
            signal: openCancellation.signal,
            run: (budget) => batch.openReady([input], budget),
          })
          if (opened.consumed !== 1 || opened.results.length !== 1)
            throw new AppFrameStorageError('Invalid drain open result')
          const result = opened.results[0]
          if (
            result?.kind === 'held' ||
            (result?.kind === 'refused' && result.reason === 'past-epoch')
          )
            throw new Error('Drain frame is unreadable')
          if (result?.kind === 'opened') record = result.record
        } else if (record === undefined) {
          try {
            const aad = crypto.frameAAD(input.ciphertext)
            const decoded = aad === null ? null : decodeAppAAD(aad)
            if (
              crypto.frameEpoch(input.ciphertext) !== null &&
              decoded?.topicID === occurrence.topicID &&
              decoded.intent === 'log'
            ) {
              await crypto.unwrap({
                bytes: input.ciphertext,
                expectedAAD: input.expectedAAD,
                frame: input.frame,
              })
              try {
                record = (await crypto.pending.list()).find((saved) => saved.frame.id === id)
              } catch (cause) {
                throw new AppFrameStorageError('Failed to reload saved drain frame', { cause })
              }
              if (record === undefined)
                throw new AppFrameStorageError('Durable drain open has no saved frame')
            }
          } catch (error) {
            if (
              isAppFrameStorageError(error) ||
              error instanceof GroupSafetyHeldError ||
              (error instanceof Error && error.name === 'FrameEpochError')
            )
              throw error
          }
        }
        if (record !== undefined && normalizeDID(record.senderDID) === localDID) {
          await crypto.pending.complete(record.frame.id)
          record = undefined
        }
        if (record !== undefined && !pendingByID.has(record.frame.id)) addPendingRecord(record)
        deliveryWalk.settled(occurrence.topicID, id)
        retryDelivery()
        return record === undefined ? 'settled' : 'staged'
      },
    }),
    deliveryWalk: () => deliveryWalk,
    stagedOnlySegments: () => {
      const active = activeTopics()
      return deliverySegments(true)
        .filter(({ topicID }) => !active.has(topicID))
        .map(({ incarnation, anchorEpoch, topicID }) => ({ incarnation, anchorEpoch, topicID }))
    },
    heldFrames: () => {
      const active = activeTopics()
      const held: Array<HeldAppFrame> = []
      const add = (topicID: string, frame: AppFrame): void => {
        const epoch =
          cursors.get(topicID)?.anchorEpoch ?? active.get(topicID)?.identity.anchorEpoch ?? null
        if (frame.sealed.state !== 'sealed') return
        held.push({
          protocol: frame.protocol,
          topicID,
          position: frame.position,
          bytes: frame.sealed.bytes,
          segment: epoch,
        })
      }
      for (const [topicID, frames] of segment) {
        for (const frame of frames) add(topicID, frame)
      }
      for (const [topicID, pushes] of staged) {
        for (const { frame } of pushes) add(topicID, frame)
      }
      return held
    },
    dropFrame: async (topicID, position) => {
      const unknown = await runAppLane(async () => {
        if (disposed) throw new PeerDisposedError('Peer is disposed')
        if (crypto.pending == null) throw new Error('durable app delivery is disabled')
        const unknown = pendingRecords.find(
          (record) =>
            protocols[record.frame.protocol] == null &&
            record.frame.topicID === topicID &&
            record.frame.position === position,
        )
        if (unknown != null) {
          return unknown
        }
        const frames = segment.get(topicID)
        const frame = frames?.find((item) => item.position === position)
        if (frames == null || frame == null) throw new Error('app frame is not buffered')
        if (
          reserved.has(frame) ||
          frame.sealed.state === 'pending' ||
          (frame.sealed.state === 'sealed' &&
            openedFrameIDs.has(frameID(topicID, frame.sealed.bytes)))
        )
          throw new Error('app frame is pending')
        if (frame.sealed.state !== 'sealed') throw new Error('app frame is already done')
        if (
          frames.some(
            (item) =>
              compareLogPositions(item.position, position) < 0 && item.sealed.state !== 'done',
          )
        ) {
          throw new Error('an earlier pending or sealed frame blocks the durable cursor')
        }
        await params.abandonFrame?.({
          frameID: frameID(topicID, frame.sealed.bytes),
          topicID,
          position,
        })
        frame.sealed = { state: 'done' }
        resumeBlocked(topicID, position)
        await advanceCursor(topicID, frames)
        return undefined
      })
      if (unknown !== undefined) {
        await params.abandonFrame?.({ frameID: unknown.frame.id, topicID, position })
        await params.completion.complete([unknown.frame.id])
        await finishRecord(unknown)
      } else await coverageBinding?.advance()
    },
    retryDelivery,
    kick,
    /** Fetches run outside the mutex; opening and non-durable handlers reserve the app lane. */
    deliver: async () => {
      await deliver()
    },
    openRetained,
    note,
    pendingRecords: () => [...pendingRecords],
    prepareOpenedDrain,
    stopOpening,
    releaseOpened: () => {
      openedReleased = true
      projectionActive = false
      ownerObservation.unsubscribe()
      discoveryObservation.unsubscribe()
      coverageBinding?.unbind()
      coverageBinding = undefined
    },
    acknowledgeOpened: async (id) => {
      if (params.deliveryOwner === undefined) {
        const saved = deliveryOwner.record(id)
        if (saved)
          deliveryOwner.completionCommitted(
            { key: params.groupKey, ids: [id], writeVersion: deliveryOwner.version() },
            openedReleased
              ? []
              : [
                  {
                    key: params.groupKey,
                    id,
                    topicID: saved.frame.topicID,
                    record: saved,
                    coverage: [],
                    sourceGeneration: null,
                  },
                ],
          )
        for (const protocol of deliveryOwner.protocols())
          if (deliveryOwner.activeIDs(protocol, 'finishing').length > 0) requestFinishing(protocol)
      }
      const record = pendingRecords.find((record) => record.frame.id === id)
      // A cold owner can prove completion while the live copy still cannot reload it.
      if (record === undefined) openedFrameIDs.delete(id)
      if (record !== undefined) {
        if (openedReleased || (disposed && params.deliveryOwner === undefined)) {
          // A disposed local projection has no executor root to finish an external proof.
          if (params.deliveryOwner === undefined) {
            const token = deliveryOwner.beginFinish(id)
            if (token !== null) deliveryOwner.finishSucceeded(token)
          }
          removePendingRecord(record)
          return
        }
        const finishing = finishRecord(record, false)
        bodyProtocols.set(finishing, record.frame.protocol)
        finishingRecords.add(finishing)
        try {
          await finishing
        } finally {
          finishingRecords.delete(finishing)
        }
      }
    },
    handoffOpened: async () => {
      deliveryHandedOff = true
      cancelWorkerStarts()
      stopOpening({ handoff: true })
      await Promise.allSettled([...pageDrains])
      while (openingTurns.size > 0) await Promise.allSettled([...openingTurns])
      await runAppLane(async () => {})
    },
    joinOpenedOwnership,
    transferOpened: async () => {
      await joinOpenedOwnership()
      projectionActive = false
      publishFinishChanges()
    },
    completeOpened: async () => {
      await closeOpening()
      let delay = 100
      while (openedFrameIDs.size !== 0) {
        try {
          await runAppLane(async () => {
            const records = (await crypto.pending?.list()) ?? []
            const saved = records.filter((record) => openedFrameIDs.has(record.frame.id))
            if (saved.length !== openedFrameIDs.size)
              throw new AppFrameStorageError('Durable open has no saved app frame')
            restoreRecords(saved)
          })
        } catch (error) {
          if (params.openedFailureSignal?.aborted) {
            throw error
          }
          // Saved plaintext must survive reload faults and disposal without another open or pull.
          await new Promise((resolve) => setTimeout(resolve, delay))
          delay = getRetryDelay(
            {
              maxAttempts: 1,
              backoff: { initialMs: delay, multiplier: 2, maxMs: 15_000, jitter: false },
            },
            2,
          )
        }
      }
      if (terminalScope === undefined) {
        for (const protocol of new Set([...Object.keys(protocols), ...deliveryOwner.protocols()]))
          scheduleWorker(protocol)
        terminalScope = deliveryExecutor.terminalDrain()
      }
      await deliveryOwner.join(terminalScope)
    },
    idle: async () => {
      await Promise.allSettled([...pageDrains])
      if (disposed) {
        const turns =
          params.deliveryExecutor === undefined
            ? deliveryOwner.protocols().map((protocol) => deliveryExecutor.joinTurn(protocol))
            : []
        await Promise.all([...deliveringRecords, ...finishingRecords, ...turns])
        return
      }
      // Report dormant health without extending the executor's shared root scope.
      // A later idle observation must not inherit a now-healthy dormant record.
      const failure = deliveryOwner.failure()
      if (failure !== null) throw failure.error
      const scope = deliveryExecutor.admitted()
      await deliveryOwner.join(scope)
      await Promise.allSettled([...deliveringRecords, ...finishingRecords])
    },
    restore: async (records): Promise<void> => {
      await runAppLane(async () => {
        restoreRecords(records)
      })
    },
    dispose: (): void => {
      disposed = true
      ownerObservation.unsubscribe()
      discoveryObservation.unsubscribe()
      pendingOwnerNotices.length = 0
      cancelWorkerStarts()
      if (params.deliveryExecutor === undefined) deliveryExecutor.stopAdmission()
      publishFinishChanges()
      stopObservingDelivery?.()
      for (const finish of openingPauses) finish()
      cancelBusyRetry?.()
      cancelBusyRetry = undefined
      busyTopics.clear()
      bufferBlockedTopics.clear()
      for (const controller of pulls.keys()) controller.abort()
      if (futureTimer != null) clearTimeout(futureTimer)
      if (retryTimer != null) clearTimeout(retryTimer)
      if (continuationTimer != null) clearTimeout(continuationTimer)
      caughtUpTimes.clear()
    },
    reset: (): void => {
      const interrupted =
        (drainingEpoch != null && drainingEpoch !== anchor().epoch) ||
        [...pulls.values()].some((epoch) => epoch !== anchor().epoch)
      openCancellation.abort(new Error('App lane generation changed'))
      openCancellation = new AbortController()
      segmentGeneration += 1
      expireTopics()
      registerDeliverySegments()
      coverage = new Map()
      provenThrough.clear()
      cancelBusyRetry?.()
      cancelBusyRetry = undefined
      busyTopics.clear()
      bufferBlockedTopics.clear()
      for (const controller of pulls.keys()) controller.abort()
      reportedPruned.clear()
      if (futureTimer != null) clearTimeout(futureTimer)
      if (retryTimer != null) clearTimeout(retryTimer)
      if (continuationTimer != null) clearTimeout(continuationTimer)
      continuationTimer = undefined
      continuationBackoff = APP_CONTINUATION_BACKOFF_MS
      retryTimer = undefined
      retryBackoff = 1000
      // Old queued work still occupies its slot. New hints request one replacement.
      retryRequested = false
      caughtUpTimes.clear()
      futureTimer = undefined
      futureDeadline = undefined
      const cleared = [...blockingFrames.values()]
      blockingFrames.clear()
      if (!disposed)
        for (const event of cleared)
          notifyAppHost(onAppDeliveryResumed, { ...event, settlement: 'resumed' })
      segment = new Map()
      cursors = new Map()
      staged = new Map()
      retained = new Set()
      if (interrupted) kick()
    },
  }
}
