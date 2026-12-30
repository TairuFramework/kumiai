import type { ProtocolDefinition } from '@enkaku/protocol'
import { defer } from '@sozai/async'
import type { Scheduler } from '@sozai/runtime'

import { RollbackSuspectedError } from './adoption-errors.js'
import {
  type AppDeliveryResumed,
  type AppDeliveryStalled,
  type AppLane,
  createAppLane,
} from './app-lane.js'
import { createAppOutboxAcceptance } from './app-outbox.js'
import type { PendingAppFrame } from './crypto.js'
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
  appLogRetentionSeconds: number
  scheduler: Scheduler
  resolveTopic: (tag: string) => string
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  sealForSegment: EpochRuntime['sealForSegment']
  runPass: () => Promise<boolean>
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
  initAppDelivery: () => void
  restorePending: () => Promise<void>
  stopPendingRestore: () => void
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
    appLogRetentionSeconds,
    scheduler,
    resolveTopic,
    ready,
    replayJournal,
    rebuildEpoch,
    sealForSegment,
    runPass,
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

  const initAppDelivery = (): void => {
    state.appOutboxAcceptance =
      mls == null
        ? undefined
        : createAppOutboxAcceptance({
            outbox: host.appOutbox,
            limit: host.appOutboxLimit,
            admission: () => mls.sendAdmission(),
            scheduler,
          })

    state.logDelivery =
      state.appOutboxAcceptance == null || mls == null
        ? undefined
        : createLogDelivery({
            monotonicNow,
            queue: state.appOutboxAcceptance,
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
                  waitsForProof: true,
                }),
              )
              state.commitLogHead = result.head == null ? null : asLogPosition(result.head)
              return result
            },
            pull: async () => {
              const isComplete = await lane.runSerial(runPass)
              if (isComplete) await healIfRequested()
              return isComplete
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
    state.logDelivery?.events.on('passFailed', ({ error }) => {
      state.lifecycle?.reportFailure(error)
    })
  }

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
        const waited = defer<void>()
        const retry = scheduler.after(backoff, () => waited.resolve(), {
          name: 'pending-frames-restore',
        })
        await Promise.race([waited.promise, pendingRestoreAborted])
        retry.cancel()
        backoff = Math.min(backoff * 2, 60_000)
      }
    }
  }

  return {
    appLane,
    pendingRestoreAborted,
    initAppDelivery,
    restorePending,
    stopPendingRestore: () => {
      abortPendingRestore?.()
    },
  }
}
