import type { HubFetchTopicResult } from '@kumiai/hub-tunnel'
import { EventEmitter, type EventsSource } from '@sozai/event'
import { getLogger } from '@sozai/log'
import { createRuntime, type Now } from '@sozai/runtime'

import type { AppOutboxAcceptance, AppOutboxEntry } from './app-outbox.js'
import type { LogPosition } from './cursor.js'
import type { SegmentFrame } from './peer-epoch.js'

const logger = getLogger(['kumiai', 'rpc'])

export type EpochFloor = { epoch: number; position: LogPosition | null; covered: boolean }
export type AppOutboxCleared = { reason: 'removed'; seqs: Array<number> }
export type CoveredFetchResult = HubFetchTopicResult

export function checkedFetchResult(result: HubFetchTopicResult): CoveredFetchResult {
  if (typeof result.gap !== 'boolean') {
    throw new Error('Commit fetch requires a boolean gap')
  }
  return result
}

type Publication = { epoch: number; floor: LogPosition | null; acknowledged: number }
type Delivered = Pick<AppOutboxEntry, 'protocol' | 'prc' | 'data'> & { epoch: number; at: number }
type LogFrame = SegmentFrame
type SealedLogFrame = LogFrame & { floor: EpochFloor }
export type LogDeliveryParams = {
  assertPublishing?: (frame: SegmentFrame) => void
  monotonicNow?: Now
  queue: AppOutboxAcceptance
  ready: () => Promise<void>
  floor: () => EpochFloor
  held: () => boolean
  stopped?: () => boolean
  probe: () => Promise<CoveredFetchResult>
  pull: () => Promise<boolean>
  heal: () => Promise<void>
  seal: (entry: AppOutboxEntry) => Promise<SealedLogFrame>
  put: (entry: AppOutboxEntry) => Promise<void>
  publish: (frame: LogFrame) => Promise<unknown> | null
  remove: (seq: number) => Promise<void>
  clear: () => Promise<void>
  cleared: (notice: AppOutboxCleared) => void
  deliveredWindowMs: number
  deliveredLimit: number
}

export type LogDeliveryEvents = { passFailed: { error: unknown } }

export type LogDelivery = {
  events: EventsSource<LogDeliveryEvents>
  trigger: () => void
  beginWalk: () => number
  certify: (epoch: number, started: number) => void
  rejoined: (anchorEpoch: number) => void
  removed: () => void
  close: () => void
}

export function createLogDelivery(params: LogDeliveryParams): LogDelivery {
  const monotonicNow = params.monotonicNow ?? createRuntime().monotonicNow
  const events = new EventEmitter<LogDeliveryEvents>({ logger })
  const publications = new Map<number, Publication>()
  const proven = new Set<number>()
  const delivered: Array<Delivered> = []
  let resend: Array<Delivered> = []
  let acknowledgements = 0
  let removed = false
  let closed = false
  let active = false
  let needed = false
  let immediate = false
  let retrying = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let backoff = 1000

  const isStopped = (): boolean => !removed && params.stopped?.() === true

  const headPastFloor = (head: string | null, floor: EpochFloor): boolean =>
    head != null && (floor.position == null || head > floor.position)

  const pruneDelivered = (): void => {
    const oldest = monotonicNow() - params.deliveredWindowMs
    while (
      delivered.length > 0 &&
      ((delivered[0]?.at ?? 0) < oldest || delivered.length > params.deliveredLimit)
    )
      delivered.shift()
  }

  const keepDelivered = (seq: number): void => {
    const entry = params.queue.entries().find((queued) => queued.seq === seq)
    const epoch = publications.get(seq)?.epoch
    if (entry == null || epoch == null) return
    const { protocol, prc, data } = entry
    delivered.push({ protocol, prc, data, epoch, at: monotonicNow() })
    pruneDelivered()
  }

  const removeProven = async (): Promise<boolean> => {
    for (const seq of proven) {
      await params.remove(seq)
      keepDelivered(seq)
      params.queue.remove(seq)
      publications.delete(seq)
      proven.delete(seq)
      if (closed) return false
    }
    return true
  }

  const certify = (epoch: number, started: number): void => {
    for (const [seq, publication] of publications) {
      if (publication.epoch === epoch && publication.acknowledged <= started) proven.add(seq)
    }
  }

  const pass = async (): Promise<void> => {
    await params.ready()
    await params.queue.ready()
    if (closed) return
    if (removed) {
      if (params.queue.lowestUnresolvedSeq() != null) return
      const seqs = params.queue.entries().map((entry) => entry.seq)
      if (seqs.length === 0) return
      await params.clear()
      params.queue.clear()
      publications.clear()
      proven.clear()
      if (!closed) params.cleared({ reason: 'removed', seqs })
      return
    }
    if (!(await removeProven()) || isStopped()) return
    while (resend.length > 0) {
      const next = resend[0]
      if (next == null || closed || params.held()) return
      const { protocol, prc, data } = next
      const frame = await params.seal({ protocol, prc, data, seq: -1, lastAttempt: null })
      if (closed || params.held()) return
      params.assertPublishing?.(frame)
      const submission = params.publish(frame)
      if (submission == null) return
      await submission
      resend.shift()
    }
    if (params.queue.entries().length === 0) return
    let count = 0
    for (const entry of params.queue.entries()) {
      if (closed || isStopped()) return
      const fence = params.queue.lowestUnresolvedSeq()
      if (fence != null && entry.seq >= fence) return
      if (count++ === 64) {
        immediate = true
        break
      }
      if (proven.has(entry.seq)) continue
      const before = await params.probe()
      if (isStopped()) return
      if (headPastFloor(before.head, params.floor())) await params.pull()
      if (closed || removed) {
        immediate = removed && params.queue.lowestUnresolvedSeq() == null
        return
      }
      if (params.held()) return
      const floor = params.floor()
      if (publications.get(entry.seq)?.epoch === floor.epoch) continue
      const frame = await params.seal(entry)
      if (closed || params.held()) return
      const needsEarlierPublication = (): boolean =>
        params.queue
          .entries()
          .some(
            (earlier) =>
              earlier.seq < entry.seq &&
              !proven.has(earlier.seq) &&
              publications.get(earlier.seq)?.epoch !== frame.floor.epoch,
          )
      if (needsEarlierPublication()) {
        immediate = true
        break
      }
      const updated: AppOutboxEntry = {
        ...entry,
        lastAttempt: {
          epoch: frame.floor.epoch,
          floor: frame.floor.position,
          attempts: (entry.lastAttempt?.attempts ?? 0) + 1,
        },
      }
      await params.put(updated)
      params.queue.replace(updated)
      if (closed || params.held()) return
      if (needsEarlierPublication()) {
        immediate = true
        break
      }
      params.assertPublishing?.(frame)
      const submission = params.publish(frame)
      if (submission == null) return
      await submission
      if (closed) return
      publications.set(entry.seq, {
        epoch: frame.floor.epoch,
        floor: frame.floor.position,
        acknowledged: ++acknowledgements,
      })
      if (params.floor().epoch !== frame.floor.epoch) {
        immediate = true
        break
      }
    }
    if (isStopped()) return
    const result = await params.probe()
    if (closed || isStopped()) return
    for (const [seq, publication] of publications) {
      if (result.head == null || (publication.floor != null && result.head <= publication.floor)) {
        proven.add(seq)
      }
    }
    if (headPastFloor(result.head, params.floor())) {
      const isComplete = await params.pull()
      if (isComplete && !params.floor().covered && !params.held() && publications.size > 0)
        await params.heal()
    }
    if (
      [...publications.values()].some((publication) => publication.epoch !== params.floor().epoch)
    )
      immediate = true
    await removeProven()
  }

  const schedule = (delay: number): void => {
    if (closed || active || timer != null) return
    timer = setTimeout(() => {
      timer = undefined
      active = true
      needed = false
      immediate = false
      void (async () => {
        let failed = false
        try {
          await pass()
          backoff = 1000
        } catch (error) {
          failed = true
          events.fire('passFailed', { error })
        } finally {
          active = false
          if (!closed) {
            retrying = failed && !isStopped()
            if (isStopped()) {
              if (needed) schedule(0)
            } else if (
              failed ||
              params.queue.entries().length > 0 ||
              resend.length > 0 ||
              (removed && needed)
            ) {
              schedule(!failed && immediate ? 0 : backoff)
              if (failed) backoff = Math.min(backoff * 2, 60_000)
            } else if (needed) schedule(0)
          }
        }
      })()
    }, delay)
  }

  return {
    events,
    trigger: (): void => {
      needed = true
      if (!active && !retrying && timer != null) {
        clearTimeout(timer)
        timer = undefined
      }
      schedule(0)
    },
    beginWalk: (): number => acknowledgements,
    certify,
    rejoined: (anchorEpoch: number): void => {
      if (closed || removed) return
      pruneDelivered()
      const queued = new Set(resend)
      for (const entry of delivered) {
        if (entry.epoch >= anchorEpoch && !queued.has(entry)) resend.push(entry)
      }
      if (resend.length === 0) return
      needed = true
      schedule(0)
    },
    removed: (): void => {
      removed = true
      delivered.length = 0
      resend = []
      params.queue.stop()
      needed = true
      schedule(0)
    },
    close: (): void => {
      closed = true
      clearTimeout(timer)
    },
  }
}
