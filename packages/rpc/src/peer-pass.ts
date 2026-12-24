import { getReporter } from '@sozai/log'

import type { GroupMLS } from './crypto.js'
import type { PeerLane } from './peer-lane.js'
import type { PeerState } from './peer-state.js'

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

const MIN_BACKOFF_MS = 1000
const MAX_BACKOFF_MS = 60_000

export type PeerPassParams = {
  state: PeerState
  host: { mls?: GroupMLS }
  lane: PeerLane
  monotonicNow: () => number
  recoveryTimeoutMs: number
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  isRebuildFailed: () => boolean
  ensureLedger: (deadline: number) => Promise<boolean>
  finalizeBootstrap: (port: GroupMLS) => Promise<void>
  pullCommits: () => Promise<boolean>
  healIfRequested: () => Promise<void>
  isAnchorRead: () => boolean
  isLogClosed: () => boolean
}

export type RunPassParams = { buildsEpoch?: boolean }

export type PeerPass = {
  runInLane: (params?: RunPassParams) => Promise<boolean>
  owe: () => void
  failed: (error: unknown) => void
  hold: (held: boolean) => void
  request: () => void
  requestOwedRead: () => void
  retryNow: () => void
  wait: () => Promise<void>
  clear: () => void
  release: () => void
}

export function createPeerPass(params: PeerPassParams): PeerPass {
  const { state, lane, isLogClosed } = params
  const { mls } = params.host
  const waiters = new Set<() => void>()
  let timer: ReturnType<typeof setTimeout> | undefined
  let isRetryTimer = false
  let isRunning = false
  let isRequested = false
  let isOwed = false
  let isHeld = false
  let skipsBackoff = false
  let owedCount = 0
  let backoff = MIN_BACKOFF_MS

  const cancel = (): void => {
    clearTimeout(timer)
    timer = undefined
    isRetryTimer = false
  }
  const nextBackoff = (): number => {
    const delay = backoff
    backoff = Math.min(backoff * 2, MAX_BACKOFF_MS)
    return delay
  }
  const schedule = (delay?: number): void => {
    if (state.disposed || isLogClosed() || isRunning || timer != null) return
    if (!isRequested && (!isOwed || isHeld)) return
    isRetryTimer = !isRequested
    timer = setTimeout(() => void fire(), delay ?? nextBackoff())
  }
  const owe = (): void => {
    owedCount++
    isOwed = true
    schedule()
  }
  const settle = (): void => {
    isOwed = false
    backoff = MIN_BACKOFF_MS
    if (isRetryTimer) cancel()
  }
  const reportFailure = (error: unknown): void => {
    if (state.disposed || state.lifecycle?.reportFailure(error) === true) return
    report(
      'A pass over the commit log failed. The group stays as it is until a retry works.',
      error,
    )
  }
  const failed = (error: unknown): void => {
    if (state.disposed) return
    reportFailure(error)
    owe()
  }

  const runInLane = async ({ buildsEpoch = true }: RunPassParams = {}): Promise<boolean> => {
    const isStopped = () => state.disposed || isLogClosed()
    if (isStopped()) return false
    const before = owedCount
    try {
      if (await params.replayJournal()) await params.rebuildEpoch()
      if (isStopped()) return false
      const isComplete = await params.ensureLedger(params.monotonicNow() + params.recoveryTimeoutMs)
      if (isStopped()) return false
      if (!isComplete) {
        owe()
        return false
      }
      if (mls != null) await params.finalizeBootstrap(mls)
      if (state.disposed) return false
      const advanced = await params.pullCommits()
      if (state.disposed) return false
      if (buildsEpoch && (advanced || params.isRebuildFailed())) await params.rebuildEpoch()
      if (owedCount === before) settle()
      return true
    } catch (error) {
      owe()
      throw error
    }
  }

  const fire = async (): Promise<void> => {
    cancel()
    if (state.disposed) return
    const wasRequested = isRequested
    const waiting = [...waiters]
    let isDone = false
    isRunning = true
    isRequested = false
    try {
      await params.ready()
      if (state.disposed) return
      const isComplete = await lane.runSerial(() => runInLane())
      if (isComplete) await params.healIfRequested()
      isDone = isComplete
    } catch (error) {
      failed(error)
    } finally {
      isRunning = false
      if (isDone) {
        for (const resolve of waiting) {
          waiters.delete(resolve)
          resolve()
        }
      } else if (wasRequested || waiters.size > 0) isRequested = true
      const isImmediate = isRequested && (isDone || skipsBackoff)
      skipsBackoff = false
      schedule(isImmediate ? 0 : undefined)
    }
  }

  const request = (): void => {
    isRequested = true
    if (isRetryTimer) cancel()
    schedule(0)
  }

  return {
    runInLane,
    owe,
    failed,
    hold: (held) => {
      isHeld = held
      if (!held) schedule()
      else if (isRetryTimer) cancel()
    },
    request,
    requestOwedRead: () => {
      if (
        !state.anchorReadOwed ||
        state.awaitingBootstrap != null ||
        state.lifecycle?.isPublishing() === false
      )
        return
      state.anchorReadOwed = false
      if (!params.isAnchorRead()) request()
    },
    retryNow: () => {
      if (state.disposed) return
      backoff = MIN_BACKOFF_MS
      isRequested = true
      cancel()
      skipsBackoff = isRunning
      schedule(0)
    },
    wait: () =>
      new Promise<void>((resolve) => {
        if (state.disposed || isLogClosed()) {
          resolve()
          return
        }
        waiters.add(resolve)
        request()
      }),
    clear: cancel,
    release: () => {
      for (const resolve of waiters) resolve()
      waiters.clear()
    },
  }
}
