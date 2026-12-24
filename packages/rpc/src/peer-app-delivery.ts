import type { ProtocolDefinition } from '@enkaku/protocol'
import { defer } from '@sozai/async'
import { getReporter } from '@sozai/log'

import { RollbackSuspectedError } from './adoption-errors.js'
import {
  type AppDeliveryResumed,
  type AppDeliveryStalled,
  type AppLane,
  createAppLane,
} from './app-lane.js'
import { createAppOutboxAcceptance } from './app-outbox.js'
import type { GroupMLS, PendingAppFrame } from './crypto.js'
import { asLogPosition } from './cursor.js'
import { adaptBusHandlers, type BusHandlerMaps } from './handlers.js'
import { notifyHost } from './host-notice.js'
import type { HubMux } from './hub-mux.js'
import { checkedFetchResult, createLogDelivery } from './log-delivery.js'
import type { EpochRuntime } from './peer-epoch.js'
import type { PeerLane } from './peer-lane.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerMLSParams, GroupPeerParams } from './peer-types.js'
import { protocolTopic } from './topic.js'

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

export type AppDeliveryHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  | 'crypto'
  | 'protocols'
  | 'handlers'
  | 'suppress'
  | 'appCursorStore'
  | 'onAppWindowPruned'
  | 'onAppDeliveryStalled'
  | 'onAppDeliveryResumed'
> &
  (
    | Pick<GroupPeerMLSParams, 'mls' | 'appOutbox' | 'appOutboxLimit' | 'onAppOutboxCleared'>
    | {
        mls?: undefined
        appOutbox?: undefined
        appOutboxLimit?: undefined
        onAppOutboxCleared?: undefined
      }
  )

export type AppDeliveryParams = {
  state: PeerState
  host: AppDeliveryHost
  lane: PeerLane
  mux: HubMux
  logSource: string
  localDID: string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  appLogRetentionSeconds: number
  resolveTopic: (tag: string) => string
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  sealForSegment: EpochRuntime['sealForSegment']
  ensureLedger: (deadline: number) => Promise<boolean>
  finalizeBootstrap: (port: GroupMLS) => Promise<void>
  reconcileCommits: () => Promise<void>
  healIfRequested: () => Promise<void>
  heldJournalID: () => string | undefined
  logSendsHeld: () => boolean
  logSubmissions: () => Set<Promise<unknown>>
  isStranded: () => boolean
  isLogClosed: () => boolean
  logClosed: AbortSignal
}

export type AppDelivery = {
  appLane: AppLane
  pendingRestoreAborted: Promise<void>
  armAppPull: (delay: number) => void
  requestAppPull: () => void
  requestOwedRead: () => void
  retryAppPull: () => void
  awaitAppPull: () => Promise<void>
  isAppPullActive: () => boolean
  setWalkRetry: (wanted: boolean) => void
  passFailed: (error: unknown) => void
  holdWalkRetry: (held: boolean) => void
  initAppDelivery: () => void
  restorePending: () => Promise<void>
  stopPendingRestore: () => void
  clearAppPullTimer: () => void
  releaseAppPull: () => void
}

export function createAppDelivery(params: AppDeliveryParams): AppDelivery {
  const {
    state,
    host,
    lane,
    mux,
    logSource,
    localDID,
    monotonicNow,
    recoveryTimeoutMs,
    appLogRetentionSeconds,
    resolveTopic,
    ready,
    replayJournal,
    rebuildEpoch,
    sealForSegment,
    ensureLedger,
    finalizeBootstrap,
    reconcileCommits,
    healIfRequested,
    heldJournalID,
    logSendsHeld,
    logSubmissions,
    isStranded,
    isLogClosed,
    logClosed,
  } = params
  const { crypto, mls, protocols, handlers, suppress, appCursorStore } = host
  const onAppWindowPruned = host.onAppWindowPruned

  const appEventHandlers = new Map<string, BusHandlerMaps['events']>()
  for (const [name, protocol] of Object.entries(protocols)) {
    appEventHandlers.set(
      name,
      adaptBusHandlers({ protocol, handlers: handlers[name] as Record<string, unknown>, suppress })
        .events,
    )
  }

  const appLane = createAppLane({
    logSource: logSource,
    cursorKey: async (tag) => {
      const topicID = resolveTopic(tag)
      const position = await state.proofs?.position()
      return {
        source: logSource,
        topicID,
        ...(position == null
          ? {}
          : {
              authority: {
                audience: position.audience,
                chainID: position.chainID,
                nodeID: position.nodeID,
              },
            }),
      }
    },
    prepare: async ({ name, anchor }) =>
      state.bindings?.prepare({
        tag: protocolTopic({ secret: anchor.secret, epoch: anchor.epoch, protocol: name }),
        historical: true,
      }) ?? 'bound',
    guardRestored: async (records) => {
      await state.bindings?.guardRestored(records)
    },
    mux,
    crypto,
    localDID,
    protocols,
    eventHandlers: appEventHandlers,
    retentionSeconds: appLogRetentionSeconds,
    anchor: () => state.anchor,
    groupID: () => state.commitTopicID,
    isLogClosed,
    logClosed,
    ...(appCursorStore != null ? { appCursorStore } : {}),
    ...(onAppWindowPruned != null ? { onAppWindowPruned } : {}),
    ...(host.onAppDeliveryStalled != null
      ? {
          onAppDeliveryStalled: (event: AppDeliveryStalled) => {
            lane.post(() => {
              if (!state.disposed) notifyHost((value) => host.onAppDeliveryStalled?.(value), event)
            })
          },
        }
      : {}),
    ...(host.onAppDeliveryResumed != null
      ? {
          onAppDeliveryResumed: (event: AppDeliveryResumed) => {
            const notify = () => {
              if (!state.disposed) notifyHost((value) => host.onAppDeliveryResumed?.(value), event)
            }
            if (lane.inSerial()) lane.post(notify)
            else queueMicrotask(notify)
          },
        }
      : {}),
    scheduleDelivery: (start) => {
      lane.post(start)
    },
  })

  let appPullActive = false
  let appPullTimer: ReturnType<typeof setTimeout> | undefined
  let appPullRetryNow = false
  const appPullWaiters = new Set<() => void>()
  let walkRetryWanted = false
  let walkRetryHeld = false
  let walkRetryArmed = false
  const armWalkRetry = (): void => {
    if (!walkRetryWanted || walkRetryHeld || appPullActive || appPullTimer != null) return
    armAppPull(state.appPullBackoff)
    walkRetryArmed = true
    state.appPullBackoff = Math.min(state.appPullBackoff * 2, 60_000)
  }
  const cancelWalkRetry = (): void => {
    if (!walkRetryArmed) return
    clearTimeout(appPullTimer)
    appPullTimer = undefined
    walkRetryArmed = false
  }
  const setWalkRetry = (wanted: boolean): void => {
    if (!wanted) {
      if (walkRetryWanted && !appPullActive) state.appPullBackoff = 1000
      cancelWalkRetry()
    }
    walkRetryWanted = wanted
    armWalkRetry()
  }
  const reportPassFailure = (error: unknown): void => {
    if (state.disposed || state.lifecycle?.reportFailure(error) === true) return
    report(
      'A pass over the commit log failed. The group stays as it is until a retry works.',
      error,
    )
  }
  const passFailed = (error: unknown): void => {
    if (state.disposed) return
    reportPassFailure(error)
    setWalkRetry(true)
  }
  const holdWalkRetry = (held: boolean): void => {
    walkRetryHeld = held
    if (held) cancelWalkRetry()
    else armWalkRetry()
  }
  const armAppPull = (delay: number): void => {
    if (appPullTimer != null) walkRetryArmed = false
    if (state.disposed || isLogClosed() || appPullActive || appPullTimer != null) return
    appPullTimer = setTimeout(() => {
      const walkRetry = walkRetryArmed
      walkRetryArmed = false
      appPullTimer = undefined
      if (state.disposed) return
      appPullActive = true
      state.appPullNeeded = false
      const waiters = [...appPullWaiters]
      let retryDelay = 0
      void (async () => {
        try {
          await ready()
          if (state.disposed) return
          await lane.runSerial(async () => {
            if (await replayJournal()) await rebuildEpoch()
            if (!(await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
              throw new Error('app pull is waiting for the ledger')
            }
            if (mls != null) await finalizeBootstrap(mls)
            await reconcileCommits()
          })
          await healIfRequested()
          if (!walkRetryWanted) state.appPullBackoff = 1000
          for (const resolve of waiters) {
            appPullWaiters.delete(resolve)
            resolve()
          }
        } catch (error) {
          reportPassFailure(error)
          if (
            walkRetry &&
            appPullWaiters.size === 0 &&
            (walkRetryWanted || crypto.pending == null)
          ) {
            walkRetryWanted = true
            return
          }
          state.appPullNeeded = true
          retryDelay = state.appPullBackoff
          state.appPullBackoff = Math.min(state.appPullBackoff * 2, 60_000)
        } finally {
          appPullActive = false
          if (state.appPullNeeded && !state.disposed) {
            armAppPull(appPullRetryNow ? 0 : retryDelay)
            appPullRetryNow = false
          } else armWalkRetry()
        }
      })()
    }, delay)
  }
  const requestAppPull = (): void => {
    state.appPullNeeded = true
    cancelWalkRetry()
    armAppPull(0)
  }
  const requestOwedRead = (): void => {
    if (
      !state.anchorReadOwed ||
      state.awaitingBootstrap != null ||
      state.lifecycle?.isPublishing() === false
    )
      return
    state.anchorReadOwed = false
    if (!appLane.isAnchorRead()) requestAppPull()
  }
  const retryAppPull = (): void => {
    if (state.disposed) return
    state.appPullBackoff = 1000
    state.appPullNeeded = true
    if (appPullTimer != null) {
      clearTimeout(appPullTimer)
      appPullTimer = undefined
      walkRetryArmed = false
    }
    appPullRetryNow = appPullActive
    armAppPull(0)
  }
  const awaitAppPull = () =>
    new Promise<void>((resolve) => {
      if (state.disposed || isLogClosed()) {
        resolve()
        return
      }
      appPullWaiters.add(resolve)
      requestAppPull()
    })

  const initAppDelivery = (): void => {
    state.appOutboxAcceptance =
      mls == null
        ? undefined
        : createAppOutboxAcceptance({
            outbox: host.appOutbox,
            limit: host.appOutboxLimit,
            admission: () => mls.sendAdmission(),
          })

    state.logDelivery =
      state.appOutboxAcceptance == null || mls == null
        ? undefined
        : createLogDelivery({
            monotonicNow,
            queue: state.appOutboxAcceptance,
            onPassFailed: (error) => state.lifecycle?.reportFailure(error),
            ready: async () => {
              await ready()
              if (heldJournalID() != null) {
                await lane.runSerial(async () => {
                  if (await replayJournal()) await rebuildEpoch()
                })
              }
            },
            floor: () => state.floor,
            stopped: isLogClosed,
            held: () =>
              isLogClosed() ||
              logSendsHeld() ||
              state.locallyRemoved ||
              isStranded() ||
              state.anchorRecoveryPending ||
              state.sealBarrier != null ||
              state.sealError != null ||
              state.activeRecovery != null ||
              !mls.sendAdmission().admissible,
            probe: async () => {
              if (state.commitTopicID == null) throw new Error('Commit topic is unavailable')
              const installed = await state.proofs?.position()
              const result = checkedFetchResult(
                await mux.fetchTopic({
                  topicID: state.commitTopicID,
                  ...(installed == null
                    ? {}
                    : { node: installed.nodeID, requireBound: installed.chainID, bound: true }),
                  ...(installed == null && state.floor.position != null
                    ? { after: state.floor.position }
                    : {}),
                  limit: 1,
                }),
              )
              state.commitLogHead = result.head == null ? null : asLogPosition(result.head)
              return result
            },
            pull: async () => {
              await lane.runSerial(async () => {
                if (await replayJournal()) await rebuildEpoch()
                await ensureLedger(monotonicNow() + recoveryTimeoutMs)
                await reconcileCommits()
              })
              await healIfRequested()
            },
            heal: async () => {
              state.healRequested = true
              await healIfRequested()
            },
            seal: async (entry) => {
              while (true) {
                const at = state.anchor
                const floor = state.floor
                const frame = await sealForSegment({
                  name: entry.protocol,
                  bytes: entry.data,
                  intent: 'log',
                })
                const epoch = crypto.frameEpoch(frame.payload)
                const snapshot = state.floor
                const admission = mls.sendAdmission()
                if (
                  state.anchor !== at ||
                  state.sealBarrier != null ||
                  (snapshot !== floor && snapshot.epoch !== epoch)
                )
                  continue
                if (snapshot.epoch !== epoch)
                  throw new Error(
                    `Application floor epoch ${snapshot.epoch} differs from the sealing epoch ${epoch}`,
                  )
                if (state.sealError != null) throw state.sealError
                if (!admission.admissible || admission.epoch !== epoch) {
                  throw new Error('Application admission snapshot moved')
                }
                return { ...frame, floor: snapshot }
              }
            },
            put: (entry) => host.appOutbox.put(entry),
            publish: (frame) => {
              if (logSendsHeld() || isLogClosed()) return null
              const { promise: completion, resolve: settle } = defer<void>()
              logSubmissions().add(completion)
              const finish = (): void => {
                logSubmissions().delete(completion)
                settle()
              }
              try {
                const submission = mux.publish({ ...frame, retain: 'log' })
                void submission.then(finish, finish)
                return submission
              } catch (error) {
                finish()
                throw error
              }
            },
            remove: (seq) => host.appOutbox.remove(seq),
            clear: () => host.appOutbox.clear(),
            cleared: (notice) => notifyHost(host.onAppOutboxCleared, notice),
            deliveredWindowMs: appLogRetentionSeconds * 1000,
            deliveredLimit: host.appOutboxLimit,
          })
  }

  let pendingRestoreTimer: ReturnType<typeof setTimeout> | undefined
  let abortPendingRestore: (() => void) | undefined
  const pendingRestoreAborted = new Promise<void>((resolve) => {
    abortPendingRestore = resolve
  })
  const restorePending = async (): Promise<void> => {
    if (crypto.pending == null) return
    let backoff = 1000
    while (!state.disposed) {
      try {
        const records = await Promise.race<Array<PendingAppFrame> | null>([
          crypto.pending.list(),
          pendingRestoreAborted.then(() => null),
        ])
        if (records == null || state.disposed) return
        await appLane.restore(records)
        return
      } catch (error) {
        if (error instanceof RollbackSuspectedError) throw error
        if (state.disposed) return
        await Promise.race([
          new Promise<void>((resolve) => {
            pendingRestoreTimer = setTimeout(resolve, backoff)
          }),
          pendingRestoreAborted,
        ])
        pendingRestoreTimer = undefined
        backoff = Math.min(backoff * 2, 60_000)
      }
    }
  }

  return {
    appLane,
    pendingRestoreAborted,
    armAppPull,
    requestAppPull,
    requestOwedRead,
    retryAppPull,
    awaitAppPull,
    isAppPullActive: () => appPullActive,
    setWalkRetry,
    passFailed,
    holdWalkRetry,
    initAppDelivery,
    restorePending,
    stopPendingRestore: () => {
      abortPendingRestore?.()
      if (pendingRestoreTimer != null) clearTimeout(pendingRestoreTimer)
    },
    clearAppPullTimer: () => {
      if (appPullTimer != null) clearTimeout(appPullTimer)
    },
    releaseAppPull: () => {
      appPullTimer = undefined
      for (const resolve of appPullWaiters) resolve()
      appPullWaiters.clear()
    },
  }
}
