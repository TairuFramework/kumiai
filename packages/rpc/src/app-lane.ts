import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import type { StoredMessage } from '@kumiai/hub-protocol'
import { sha256 } from '@noble/hashes/sha2.js'
import { fromUTF, toB64U, toUTF } from '@sozai/codec'

import type { Anchor } from './anchor.js'
import { decodeAppAAD, encodeAppAAD } from './app-aad.js'
import type { AppCursorKey, AppCursorStore, AppWindowPruned } from './app-cursor.js'
import {
  type GroupCrypto,
  type GroupUnwrapResult,
  isAppFrameStorageError,
  isFrameAhead,
  type PendingAppFrame,
} from './crypto.js'
import { asLogPosition, assertForwardPage, type LogPosition } from './cursor.js'
import { PeerErrors } from './error-registry.js'
import { LogClosedError } from './errors.js'
import type { BusHandlerMaps } from './handlers.js'
import { notifyHost } from './host-notice.js'
import type { FetchGuard, HubMux } from './hub-mux.js'
import { retentionOf } from './protocol.js'
import { protocolTopic } from './topic.js'

const APP_FETCH_LIMIT = 100

export type AppFrame = {
  position: LogPosition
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
  reason?: 'unknown-protocol' | 'future-epoch'
}

export type AppDeliveryResumed = Omit<AppDeliveryStalled, 'error'>

function frameID(topicID: string, bytes: Uint8Array): string {
  const topic = fromUTF(topicID)
  const input = new Uint8Array(4 + topic.length + bytes.length)
  new DataView(input.buffer).setUint32(0, topic.length, false)
  input.set(topic, 4)
  input.set(bytes, 4 + topic.length)
  return toB64U(sha256(input))
}

type AppCursor = {
  key: AppCursorKey
  topicID: string
  position: LogPosition | null
  fetched: LogPosition | null
  pending: LogPosition | null
  reload: boolean
}

type ReportPrunedWindowParams = {
  name: string
  key: AppCursorKey
  cursor: string
  oldest: string | null
}

function appCursorKeyID(key: AppCursorKey): string {
  return JSON.stringify([
    key.source,
    key.topicID,
    key.authority?.audience,
    key.authority?.chainID,
    key.authority?.nodeID,
  ])
}

export type AppLaneParams = {
  logSource: string
  cursorKey?: (topicID: string) => Promise<AppCursorKey>
  prepare?: (params: { name: string; anchor: Anchor }) => Promise<'bound' | 'empty'>
  guardRestored?: (records: Array<PendingAppFrame>) => Promise<void>
  mux: HubMux
  crypto: GroupCrypto
  localDID: string
  protocols: Record<string, ProtocolDefinition>
  eventHandlers: Map<string, BusHandlerMaps['events']>
  retentionSeconds: number
  appCursorStore?: AppCursorStore | undefined
  onAppWindowPruned?: ((event: AppWindowPruned) => void | Promise<void>) | undefined
  onAppDeliveryStalled?: ((event: AppDeliveryStalled) => void) | undefined
  onAppDeliveryResumed?: ((event: AppDeliveryResumed) => void) | undefined
  scheduleDelivery?: ((start: () => void) => void) | undefined
  isLogClosed?: (() => boolean) | undefined
  logClosed?: AbortSignal | undefined
  anchor: () => Anchor
  groupID: () => string | undefined
}

export type NoteParams = {
  name: string
  topicID: string
  message: StoredMessage
  failure: unknown
}

export type AppLane = {
  deliver: (options?: { onlyOpen?: boolean }) => Promise<void>
  isAnchorRead: () => boolean
  dropFrame: (topicID: string, position: string) => Promise<void>
  retryDelivery: (topicID?: string) => void
  note: (params: NoteParams) => void
  reset: () => void
  pendingRecords: () => Array<PendingAppFrame>
  restore: (records: Array<PendingAppFrame>) => Promise<void>
  dispose: () => void
}

type TakeAppFrameParams = {
  frames: Array<AppFrame>
  incoming: AppFrame
  durable: boolean
}

function takeAppFrame({ frames, incoming, durable }: TakeAppFrameParams): void {
  let index = frames.length
  while (index > 0 && (frames[index - 1] as AppFrame).position > incoming.position) index -= 1
  const existing = index > 0 ? (frames[index - 1] as AppFrame) : undefined
  if (existing?.position === incoming.position) {
    if (!durable) {
      if (incoming.sealed.state === 'done') existing.sealed = incoming.sealed
      return
    }
    if (existing.sealed.state === 'pending') return
    if (incoming.sealed.state === 'pending') {
      existing.sealed = incoming.sealed
    } else if (existing.sealed.state === 'done') {
      existing.sealed = incoming.sealed
    }
    return
  }
  frames.splice(index, 0, incoming)
}

export function createAppLane(params: AppLaneParams): AppLane {
  const {
    logSource,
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
    isLogClosed = () => false,
    anchor,
    groupID,
  } = params

  let segment = new Map<string, Array<AppFrame>>()
  const pendingRecords: Array<PendingAppFrame> = []
  const reportedPruned = new Map<string, Set<string>>()
  const blockingFrames = new Map<string, AppDeliveryResumed>()
  let disposed = false
  const reportedUnknown = new Map<string, AppDeliveryResumed>()
  let pendingNotices: Array<() => void> | undefined
  const notifyAppHost = <T>(callback: ((event: T) => void) | undefined, event: T): void => {
    if (callback == null) return
    const notify = () => {
      if (!disposed) notifyHost(callback, event)
    }
    if (pendingNotices == null) notify()
    else pendingNotices.push(notify)
  }
  const blockingKey = (topicID: string, position: string): string => `${topicID}\u0000${position}`
  const resumeBlocked = (topicID: string, position: string): void => {
    const key = blockingKey(topicID, position)
    const event = blockingFrames.get(key)
    if (event == null || disposed) return
    blockingFrames.delete(key)
    notifyAppHost(onAppDeliveryResumed, event)
  }
  const resumeUnknown = (record: PendingAppFrame): void => {
    const event = reportedUnknown.get(record.frame.id)
    if (event == null || disposed) return
    reportedUnknown.delete(record.frame.id)
    notifyAppHost(onAppDeliveryResumed, event)
  }
  type ReportBlockedParams = {
    protocol: string
    topicID: string
    position: string
    error: Error
    reason?: AppDeliveryStalled['reason']
  }

  const reportBlocked = ({
    protocol,
    topicID,
    position,
    error,
    reason,
  }: ReportBlockedParams): void => {
    const key = blockingKey(topicID, position)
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
  const workers = new Map<
    string,
    {
      running: boolean
      requested: boolean
      retryNow: boolean
      backoff: number
      timer?: ReturnType<typeof setTimeout>
    }
  >()

  let cursors = new Map<string, AppCursor>()
  const coverage = new Map<string, { frames: Array<AppFrame>; cursor: AppCursor }>()

  let staged = new Map<string, Array<{ topicID: string; frame: AppFrame }>>()

  const retained = new Set<string>()

  let tail: Promise<void> = Promise.resolve()
  const runAppLane = <T>(fn: () => Promise<T>): Promise<T> => {
    const op = tail.then(async () => {
      const notices: Array<() => void> = []
      pendingNotices = notices
      try {
        return await fn()
      } finally {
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

  const reportPrunedWindow = async (report: ReportPrunedWindowParams): Promise<void> => {
    const { name, key, cursor, oldest } = report
    const keyID = appCursorKeyID(key)
    const group = groupID()
    if (onAppWindowPruned == null || group == null) return
    let positions = reportedPruned.get(keyID)
    if (positions == null) {
      positions = new Set()
      reportedPruned.set(keyID, positions)
    }
    if (positions.has(cursor)) return
    positions.add(cursor)
    try {
      await onAppWindowPruned({ groupID: group, protocol: name, cursor, oldest })
    } catch {}
  }

  const reconcileCursor = async ({
    cursor,
    frames,
  }: {
    cursor: AppCursor
    frames: Array<AppFrame>
  }): Promise<void> => {
    if (cursor.reload || cursor.pending != null) {
      const stored = (await appCursorStore?.load(cursor.key)) ?? null
      cursor.position = stored == null ? null : asLogPosition(stored)
      if (cursor.reload) {
        cursor.fetched = null
        cursor.reload = false
      }
      if (cursor.pending != null) {
        if (cursor.position == null || cursor.position < cursor.pending) {
          await appCursorStore?.save({ ...cursor.key, position: cursor.pending })
          cursor.position = cursor.pending
        }
        cursor.pending = null
        while (
          frames[0]?.sealed.state === 'done' &&
          cursor.position != null &&
          frames[0].position <= cursor.position
        )
          frames.shift()
      }
    }
  }

  const laneFor = async (name: string): Promise<{ frames: Array<AppFrame>; cursor: AppCursor }> => {
    const at = anchor()
    const tag = protocolTopic({ secret: at.secret, epoch: at.epoch, protocol: name })
    const key = structuredClone(
      (await params.cursorKey?.(tag)) ?? { source: logSource, topicID: tag },
    )
    if (key.source !== logSource) throw new Error('App cursor source differs')
    const keyID = appCursorKeyID(key)
    let lane = coverage.get(keyID)
    if (lane == null) {
      const stored = (await appCursorStore?.load(key)) ?? null
      lane = {
        frames: [],
        cursor: {
          key,
          topicID: key.topicID,
          position: stored != null ? asLogPosition(stored) : null,
          fetched: null,
          pending: null,
          reload: false,
        },
      }
      coverage.set(keyID, lane)
    }
    const { frames, cursor } = lane
    await reconcileCursor(lane)
    segment.set(name, frames)
    cursors.set(name, cursor)
    return { frames, cursor }
  }

  const pruneCoverage = (): void => {
    const active = new Set(cursors.values())
    for (const [keyID, { frames, cursor }] of coverage) {
      if (active.has(cursor) || cursor.pending != null) continue
      const reloadable = cursor.reload || appCursorStore != null
      const recoverable = frames.every(
        (frame) => crypto.pending != null && frame.sealed.state !== 'sealed',
      )
      if (!reloadable || !recoverable) continue
      coverage.delete(keyID)
      reportedPruned.delete(keyID)
    }
  }

  const loadSegment = async (guard?: FetchGuard): Promise<boolean> => {
    let complete = true
    const loadOne = async (name: string): Promise<void> => {
      if ((await params.prepare?.({ name, anchor: anchor() })) === 'empty') {
        segment.delete(name)
        cursors.delete(name)
        complete = false
        return
      }
      const { frames, cursor } = await laneFor(name)
      const topicID = cursor.topicID
      if (!retained.has(topicID)) {
        retained.add(topicID)
        mux.retainTopic(topicID, {
          retention: retentionSeconds,
          ...(cursor.key.authority == null ? {} : { requireBound: cursor.key.authority.chainID }),
        })
      }

      for (const push of staged.get(name) ?? []) {
        if (push.topicID === topicID)
          takeAppFrame({ frames, incoming: push.frame, durable: crypto.pending != null })
      }
      staged.delete(name)

      let after: LogPosition | null = cursor.fetched ?? cursor.position
      while (true) {
        const result = await mux.fetchTopic({
          topicID,
          ...(guard == null ? {} : { guard }),
          ...(after != null ? { after } : {}),
          limit: APP_FETCH_LIMIT,
          ...(cursor.key.authority == null
            ? {}
            : {
                requireBound: cursor.key.authority.chainID,
                node: cursor.key.authority.nodeID,
                bound: true,
              }),
        })
        assertForwardPage(after, result.messages)
        if (result.gap && (after != null || cursor.key.authority != null))
          await reportPrunedWindow({
            name,
            key: cursor.key,
            cursor: after ?? '',
            oldest: result.oldest,
          })
        for (const message of result.messages) {
          const position = asLogPosition(message.sequenceID)
          const restored = pendingRecords.find(
            (record) =>
              record.frame.protocol === name &&
              record.frame.topicID === topicID &&
              record.frame.position === position,
          )
          takeAppFrame({
            frames,
            incoming: {
              position,
              sealed:
                restored != null
                  ? { state: 'pending', id: restored.frame.id }
                  : normalizeDID(message.senderDID) === localDID
                    ? { state: 'done' }
                    : { state: 'sealed', bytes: message.payload },
            },
            durable: crypto.pending != null,
          })
          after = position
        }
        cursor.fetched = after
        if (result.messages.length === 0 || after === result.head) break
      }
    }
    const results = await Promise.allSettled(Object.keys(protocols).map(loadOne))
    const failure = results.find((result) => result.status === 'rejected')
    if (failure?.status === 'rejected') throw failure.reason
    pruneCoverage()
    return complete
  }

  const advanceCursor = async (name: string, frames: Array<AppFrame>): Promise<void> => {
    const cursor = cursors.get(name)
    if (cursor == null) return
    await reconcileCursor({ cursor, frames })
    let passed = 0
    let position: LogPosition | null = null
    while (passed < frames.length && (frames[passed] as AppFrame).sealed.state === 'done') {
      position = (frames[passed] as AppFrame).position
      passed += 1
    }
    if (position != null && (cursor.position == null || position > cursor.position)) {
      cursor.pending = position
      await appCursorStore?.save({ ...cursor.key, position })
      cursor.position = position
      cursor.pending = null
    }
    if (passed > 0) frames.splice(0, passed)
  }

  const orderedRecords = (name: string): Array<PendingAppFrame> =>
    pendingRecords
      .filter((record) => record.frame.protocol === name)
      .sort(
        (a, b) =>
          a.frame.segment - b.frame.segment || a.frame.position.localeCompare(b.frame.position),
      )

  const blockedByEarlierSealed = (record: PendingAppFrame): boolean => {
    const cursor = cursors.get(record.frame.protocol)
    if (cursor?.topicID !== record.frame.topicID) return false
    return (segment.get(record.frame.protocol) ?? []).some(
      (frame) => frame.position < record.frame.position && frame.sealed.state === 'sealed',
    )
  }

  const finishRecord = async (record: PendingAppFrame): Promise<void> => {
    if (disposed) return
    await params.guardRestored?.([record])
    await crypto.pending?.complete(record.frame.id)
    if (disposed) return
    await runAppLane(async () => {
      const index = pendingRecords.findIndex((item) => item.frame.id === record.frame.id)
      if (index !== -1) pendingRecords.splice(index, 1)
      resumeBlocked(record.frame.topicID, record.frame.position)
      resumeUnknown(record)
      const cursor = cursors.get(record.frame.protocol)
      if (cursor?.topicID !== record.frame.topicID) return
      const frames = segment.get(record.frame.protocol)
      if (frames == null) return
      const buffered = frames.find((frame) => frame.position === record.frame.position)
      if (buffered?.sealed.state === 'pending' && buffered.sealed.id === record.frame.id) {
        buffered.sealed = { state: 'done' }
      }
      await advanceCursor(record.frame.protocol, frames)
    })
  }

  const deliverRecord = async (record: PendingAppFrame): Promise<void> => {
    if (disposed) return
    await params.guardRestored?.([record])
    if (protocols[record.frame.protocol] == null) return
    let message: { payload?: { typ?: string; prc?: unknown; data?: unknown } } | undefined
    try {
      message = JSON.parse(toUTF(record.payload))
    } catch {}
    const prc = message?.payload?.prc
    const protocol = protocols[record.frame.protocol]
    const events = appEventHandlers.get(record.frame.protocol)
    if (
      normalizeDID(record.senderDID) !== localDID &&
      message?.payload?.typ === 'event' &&
      typeof prc === 'string' &&
      protocol != null &&
      retentionOf({ protocol, procedureName: prc }) === 'log' &&
      events != null
    ) {
      const event = {
        data: message.payload.data ?? {},
        senderDID: normalizeDID(record.senderDID),
        frame: record.frame,
      }
      await events.emit(prc, event)
    }
    if (!disposed) await finishRecord(record)
  }

  const scheduleWorker = (name: string, delay = 0): void => {
    if (disposed || crypto.pending == null) return
    let worker = workers.get(name)
    if (worker == null) {
      worker = { running: false, requested: false, retryNow: false, backoff: 1000 }
      workers.set(name, worker)
    }
    worker.requested = true
    if (worker.running || worker.timer != null) return
    worker.timer = setTimeout(() => {
      if (disposed) return
      worker.timer = undefined
      worker.running = true
      worker.requested = false
      void (async () => {
        let failed = false
        try {
          while (!disposed) {
            const record = orderedRecords(name)[0]
            if (
              record == null ||
              protocols[record.frame.protocol] == null ||
              (await runAppLane(async () => blockedByEarlierSealed(record)))
            )
              break
            if (disposed) break
            try {
              await deliverRecord(record)
              worker.backoff = 1000
            } catch {
              failed = true
              break
            }
          }
        } finally {
          worker.running = false
          if (worker.retryNow) {
            worker.retryNow = false
            scheduleWorker(name)
          } else if (failed) {
            const retry = worker.backoff
            worker.backoff = Math.min(worker.backoff * 2, 60_000)
            scheduleWorker(name, retry)
          } else if (worker.requested) {
            scheduleWorker(name)
          }
        }
      })()
    }, delay)
  }

  const retryDelivery = (topicID?: string): void => {
    if (disposed) return
    const names = new Set([
      ...workers.keys(),
      ...pendingRecords.map((record) => record.frame.protocol),
    ])
    for (const name of names) {
      if (
        topicID != null &&
        cursors.get(name)?.topicID !== topicID &&
        !pendingRecords.some(
          (record) => record.frame.protocol === name && record.frame.topicID === topicID,
        )
      )
        continue
      const worker = workers.get(name)
      if (worker != null) {
        worker.backoff = 1000
        worker.retryNow = worker.running
        if (worker.timer != null) {
          clearTimeout(worker.timer)
          worker.timer = undefined
        }
      }
      scheduleWorker(name)
    }
  }

  const openLog: FetchGuard = {
    assert: () => {
      if (isLogClosed()) throw new LogClosedError('The log of this peer is closed')
    },
    signal: params.logClosed ?? new AbortController().signal,
  }

  let syncScheduled = false
  const scheduleSync = (): void => {
    if (syncScheduled) return
    syncScheduled = true
    void runAppLane(async () => {
      syncScheduled = false
      await loadSegment(openLog)
      for (const [name, frames] of segment) await advanceCursor(name, frames)
    }).catch(() => {})
  }

  const note = ({ name, topicID, message, failure }: NoteParams): void => {
    const position = message.logPosition
    if (position == null) return
    if (crypto.pending != null) {
      scheduleSync()
      return
    }
    const ahead = isFrameAhead(failure)
    let pushes = staged.get(name)
    if (pushes == null) {
      pushes = []
      staged.set(name, pushes)
    }
    pushes.push({
      topicID,
      frame: {
        position: asLogPosition(position),
        sealed: ahead ? { state: 'sealed', bytes: message.payload } : { state: 'done' },
      },
    })
    scheduleSync()
  }

  let readAnchor: Anchor | undefined
  const drain = async (guard?: FetchGuard): Promise<void> => {
    const reading = anchor()
    await params.guardRestored?.(pendingRecords)
    const complete = await loadSegment(guard)
    for (const [name, frames] of segment) {
      const events = appEventHandlers.get(name)
      const cursor = cursors.get(name)
      if (cursor == null || frames.length === 0 || (events == null && crypto.pending == null)) {
        continue
      }
      for (const frame of frames) {
        if (frame.sealed.state !== 'sealed') continue
        const sealed = frame.sealed.bytes
        if (crypto.frameEpoch(sealed) == null) {
          frame.sealed = { state: 'done' }
          resumeBlocked(cursor.topicID, frame.position)
          continue
        }
        if (crypto.pending != null) {
          const decoded = decodeAppAAD(crypto.frameAAD(sealed) ?? new Uint8Array())
          if (decoded?.topicID !== cursor.topicID || decoded.intent !== 'log') {
            frame.sealed = { state: 'done' }
            resumeBlocked(cursor.topicID, frame.position)
            continue
          }
        }
        const ref =
          crypto.pending == null
            ? undefined
            : {
                id: frameID(cursor.topicID, sealed),
                topicID: cursor.topicID,
                protocol: name,
                segment: anchor().epoch,
                position: frame.position,
              }
        let opened: GroupUnwrapResult
        try {
          opened = await crypto.unwrap({
            bytes: sealed,
            expectedAAD: encodeAppAAD({ topicID: cursor.topicID, intent: 'log' }),
            ...(ref == null ? {} : { frame: ref }),
          })
        } catch (error) {
          if (isFrameAhead(error)) {
            if (crypto.pending != null) {
              reportBlocked({
                protocol: name,
                topicID: cursor.topicID,
                position: frame.position,
                error: new Error(`frame claims future epoch ${error.frameEpoch}`),
                reason: 'future-epoch',
              })
            }
            continue
          }
          if (crypto.pending != null && isAppFrameStorageError(error)) {
            reportBlocked({
              protocol: name,
              topicID: cursor.topicID,
              position: frame.position,
              error,
            })
            throw error
          }
          frame.sealed = { state: 'done' }
          resumeBlocked(cursor.topicID, frame.position)
          continue
        }
        if (ref != null) {
          const record = {
            frame: ref,
            payload: opened.payload,
            senderDID: opened.senderDID,
          }
          frame.sealed = { state: 'pending', id: record.frame.id }
          pendingRecords.push(record)
          continue
        }
        frame.sealed = { state: 'done' }
        resumeBlocked(cursor.topicID, frame.position)
        if (events == null) continue
        const senderDID = normalizeDID(opened.senderDID)
        if (senderDID === localDID) continue
        let message: { payload?: { typ?: string; prc?: unknown; data?: unknown } }
        try {
          message = JSON.parse(toUTF(opened.payload))
        } catch {
          continue
        }
        const prc = message.payload?.prc
        if (message.payload?.typ !== 'event' || typeof prc !== 'string') continue
        const protocol = protocols[name]
        if (protocol === undefined) continue
        if (retentionOf({ protocol, procedureName: prc }) !== 'log') continue
        try {
          await events.emit(prc, { data: message.payload.data ?? {}, senderDID })
        } catch {}
      }
      await advanceCursor(name, frames)
    }
    if (complete) readAnchor = reading
  }

  return {
    dropFrame: (topicID, position) =>
      runAppLane(async () => {
        if (crypto.pending == null) throw new Error('durable app delivery is disabled')
        const unknown = pendingRecords.find(
          (record) =>
            protocols[record.frame.protocol] == null &&
            record.frame.topicID === topicID &&
            record.frame.position === position,
        )
        if (unknown != null) {
          await params.guardRestored?.([unknown])
          await crypto.pending.complete(unknown.frame.id)
          pendingRecords.splice(pendingRecords.indexOf(unknown), 1)
          resumeUnknown(unknown)
          return
        }
        const entry = [...cursors.entries()].find(([, cursor]) => cursor.topicID === topicID)
        if (entry == null) throw new Error('app frame is not buffered')
        const [name] = entry
        const frames = segment.get(name)
        const frame = frames?.find((item) => item.position === position)
        if (frames == null || frame == null) throw new Error('app frame is not buffered')
        if (frame.sealed.state === 'pending') throw new Error('app frame is pending')
        if (frame.sealed.state !== 'sealed') throw new Error('app frame is already done')
        if (frames.some((item) => item.position < position && item.sealed.state !== 'done')) {
          throw new Error('an earlier pending or sealed frame blocks the durable cursor')
        }
        frame.sealed = { state: 'done' }
        resumeBlocked(topicID, position)
        await advanceCursor(name, frames)
      }),
    retryDelivery,
    isAnchorRead: () => readAnchor === anchor(),
    deliver: async ({ onlyOpen = false } = {}): Promise<void> => {
      try {
        await runAppLane(() => drain(onlyOpen ? openLog : undefined))
      } catch (error) {
        if (!onlyOpen || !PeerErrors.isDirect(error, 'LOG_CLOSED')) throw error
      } finally {
        if (crypto.pending != null && !disposed) {
          for (const record of pendingRecords) reportUnknown(record)
          for (const name of new Set(pendingRecords.map((record) => record.frame.protocol))) {
            scheduleDelivery(() => scheduleWorker(name))
          }
        }
      }
    },
    note,
    pendingRecords: () => [...pendingRecords],
    restore: async (records): Promise<void> => {
      await runAppLane(async () => {
        await params.guardRestored?.(records)
        for (const record of records) {
          reportUnknown(record)
          if (!pendingRecords.some((item) => item.frame.id === record.frame.id)) {
            pendingRecords.push(record)
          }
        }
        pendingRecords.sort(
          (a, b) =>
            a.frame.segment - b.frame.segment || a.frame.position.localeCompare(b.frame.position),
        )
      })
    },
    dispose: (): void => {
      disposed = true
      for (const worker of workers.values()) {
        if (worker.timer != null) clearTimeout(worker.timer)
      }
    },
    reset: (): void => {
      const cleared = [...blockingFrames.values()]
      blockingFrames.clear()
      if (!disposed) for (const event of cleared) notifyAppHost(onAppDeliveryResumed, event)
      for (const { cursor } of coverage.values()) cursor.reload = true
      segment = new Map()
      cursors = new Map()
      staged = new Map()
    },
  }
}
