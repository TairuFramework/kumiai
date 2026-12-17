import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { defaultJitter, encodeEventFrame } from '@kumiai/broadcast'
import {
  type ChainNodeStatus,
  HUB_ERROR_CODES,
  hubErrorCodeOf,
  type StoredMessage,
} from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { defer } from '@sozai/async'
import { fromB64U, toB64U } from '@sozai/codec'
import { createRuntime } from '@sozai/runtime'

import { createAdoptionCoordinator } from './adoption.js'
import { RollbackSuspectedError } from './adoption-errors.js'
import { requestedNodes, validateInfo } from './adoption-validation.js'
import { createAnchorSlotQueue } from './anchor-slot.js'
import { createAnchoredCommitLane } from './anchored-commit.js'
import { createAnchoredLifecycle } from './anchored-lifecycle.js'
import { createAnchoredRecoveryFlow } from './anchored-recovery-flow.js'
import { createAnchoredCommitWalker } from './anchored-walk.js'
import { type AppDeliveryResumed, type AppDeliveryStalled, createAppLane } from './app-lane.js'
import { createAppOutboxAcceptance } from './app-outbox.js'
import { type AppliedCommit, digestAppliedCommit } from './classify.js'
import { decodeCommitFrame } from './commit-frame.js'
import type { PendingAppFrame } from './crypto.js'
import { asLogPosition } from './cursor.js'
import { HubActivationError, PeerDisposedError } from './errors.js'
import { adaptBusHandlers, type BusHandlerMaps } from './handlers.js'
import {
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'
import { createHostBoundary, wrapAnchoredHub, wrapPeerHost } from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import {
  assertPeerAnchorConfiguration,
  createRegistrationCoordinator,
  type HubGroupIdentity,
  readHubIdentity,
} from './hub-activation.js'
import { createHubMux, type HubMux } from './hub-mux.js'
import { createHubProofManager, hubPublicationProof } from './hub-proof.js'
import { createCommitEntryResolvers } from './ledger-entries.js'
import { checkedFetchResult, createLogDelivery } from './log-delivery.js'
import { createInstalledNodeWatcher } from './node-status.js'
import { createAnchorRotation } from './peer-anchor-rotation.js'
import { createCommitCursor } from './peer-commit-cursor.js'
import { createCommitLane } from './peer-commit-lane.js'
import { createCommitWalk } from './peer-commit-walk.js'
import { createEpochRuntime } from './peer-epoch.js'
import { createPeerLane } from './peer-lane.js'
import { createLedgerBootstrap } from './peer-ledger-bootstrap.js'
import { createOwedIntent } from './peer-owed-intent.js'
import { createRecovery } from './peer-recovery.js'
import { createRecoveryRecord } from './peer-recovery-record.js'
import { createPeerRendezvous } from './peer-rendezvous.js'
import { createPeerState } from './peer-state.js'
import {
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_DEADLINE_MS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
  DEFAULT_RECOVERY_DEADLINE_MS,
  DEFAULT_RECOVERY_JITTER_MS,
  DEFAULT_RECOVERY_TIMEOUT_MS,
  type GroupPeer,
  type GroupPeerParams,
  type ProtocolSurface,
} from './peer-types.js'
import { retentionOf } from './protocol.js'
import { encodeRecoveryConfirmRequest } from './recovery.js'
import { waitForRecoveryConfirmation } from './recovery-confirmation.js'
import type { RecoveryJournal } from './recovery-journal.js'
import { mergeOwedIntent } from './recovery-journal.js'
import { decodeOwedIntent } from './recovery-record.js'
import { commitTopic, inboxTopic, protocolTopic, rendezvousTopic } from './topic.js'
import { createTopicBindings } from './topic-bindings.js'
import { createTopicResolver } from './topic-resolver.js'

export {
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
  type GroupPeer,
  type GroupPeerAdoptionMethods,
  type GroupPeerMLSParams,
  type GroupPeerParams,
  type InternalSurface,
  type ProtocolSurface,
  type RecoveryEvent,
  type RecoveryFailureDetails,
  type RecoveryFailureReason,
  type RecoveryTrigger,
  type StrandConfidence,
  type StrandKind,
  type StrandObservation,
} from './peer-types.js'

export function createGroupPeer<Protocols extends Record<string, ProtocolDefinition>>(
  input: GroupPeerParams<Protocols>,
): GroupPeer<Protocols> {
  const logSource = input.logSource
  if (typeof logSource !== 'string' || !/^[\x20-\x7e]{1,128}$/.test(logSource)) {
    throw new HubActivationError({ phase: 'configuration', cause: new Error('Invalid logSource') })
  }
  const rawMLS = input.mls
  const boundary = createHostBoundary()
  const params = wrapPeerHost(boundary, input)
  const {
    hub: hostHub,
    crypto,
    mls,
    recoveryJournal,
    anchorStore,
    appCursorStore,
    protocols,
    handlers,
    suppress,
  } = params
  const abort = new AbortController()
  const state = createPeerState({ epoch: crypto.epoch() })
  const assertMemberPublishing = () => {
    if (state.walker?.isStranded())
      throw new HubActivationError({ phase: 'proof', cause: 'Anchored publication is stranded' })
    state.lifecycle?.assertPublishing()
  }
  const slots = anchorStore == null ? undefined : createAnchorSlotQueue({ store: anchorStore })
  let transport = hostHub
  const readHubInfo = hostHub.info?.bind(hostHub)
  const proofOptions = (topicID: string) => {
    if (state.hubIdentity == null || state.proofs == null) return {}
    return {
      proof:
        topicID === state.hubIdentity.rendezvousTopicID
          ? state.proofs.rendezvousProof
          : state.proofs.epochProof,
    }
  }
  const hub: LogHub = {
    get chain() {
      return transport.chain
    },
    get connectionGate() {
      return transport.connectionGate
    },
    get events() {
      return transport.events
    },
    info: readHubInfo,
    publish: async (request) => {
      try {
        return await transport.publish({
          ...request,
          ...(state.hubIdentity == null || state.proofs == null
            ? {}
            : {
                proof: hubPublicationProof({
                  identity: state.hubIdentity,
                  proofs: state.proofs,
                  request,
                }),
              }),
        })
      } catch (error) {
        const code = hubErrorCodeOf(error)
        if (code === HUB_ERROR_CODES.staleEpoch || code === HUB_ERROR_CODES.superseded)
          state.watcher?.trigger()
        throw error
      }
    },
    subscribe: (request) =>
      transport.subscribe({
        ...request,
        ownerSignal: abort.signal,
        ...(state.hubIdentity == null ? {} : { requireBound: state.hubIdentity.chainID }),
        ...proofOptions(request.topicID),
      }),
    unsubscribe: (request) => transport.unsubscribe?.({ ...request, ownerSignal: abort.signal }),
    fetchTopic: (request) =>
      transport.fetchTopic({
        ...request,
        ...(state.hubIdentity == null ? {} : { requireBound: state.hubIdentity.chainID }),
        ...proofOptions(request.topicID),
      }),
    receive: (request) => transport.receive(request),
  }
  const resolveTopic = (tag: string) =>
    createTopicResolver({
      chainID: state.hubIdentity == null ? null : fromB64U(state.hubIdentity.chainID),
    }).resolve(tag)
  const installedStatus = async (): Promise<ChainNodeStatus> => {
    if (state.hubIdentity == null || state.proofs == null || hub.chain == null)
      throw new HubActivationError({ phase: 'configuration', cause: 'Missing anchored context' })
    const position = await state.proofs.position()
    const info = await hub.chain.info({
      chainID: state.hubIdentity.chainID,
      nodes: [position.nodeID],
    })
    assertLive()
    validateInfo(info, state.hubIdentity.anchor.genesisKey)
    const status = requestedNodes(info, [position.nodeID]).get(position.nodeID)
    if (status == null)
      throw new HubActivationError({ phase: 'proof', cause: 'Missing installed status' })
    return status
  }
  if (crypto.pending != null && mls == null) {
    throw new Error('GroupCrypto.pending requires mls and the durable commit lane')
  }
  const localDID = normalizeDID(params.localDID)
  const onAppWindowPruned = params.onAppWindowPruned
  const platformRuntime = createRuntime(params.runtime)
  const { getRandomID, monotonicNow } = platformRuntime
  const newPublishID = getRandomID
  const recoveryTimeoutMs = params.recovery?.timeoutMs ?? DEFAULT_RECOVERY_TIMEOUT_MS
  const recoveryDeadlineMs = params.recovery?.deadlineMs ?? DEFAULT_RECOVERY_DEADLINE_MS
  const getReplyDelayMs =
    params.recovery?.getDelayMs ?? (() => defaultJitter(DEFAULT_RECOVERY_JITTER_MS))
  const commitLogRetentionSeconds =
    params.commitLogRetentionSeconds ?? DEFAULT_COMMIT_LOG_RETENTION_SECONDS
  const appLogRetentionSeconds = params.appLogRetentionSeconds ?? DEFAULT_APP_LOG_RETENTION_SECONDS
  const commitDeadlineMs = params.commitDeadlineMs ?? DEFAULT_COMMIT_DEADLINE_MS
  const mux: HubMux = createHubMux({
    monotonicNow,
    assertPublishing: (publication) => {
      if (
        state.hubIdentity != null &&
        publication.topicID !== state.hubIdentity.commitTopicID &&
        publication.topicID !== state.hubIdentity.rendezvousTopicID
      )
        assertMemberPublishing()
    },
    hub,
    localDID,
    ...(params.onSubscribeFailed != null ? { onSubscribeFailed: params.onSubscribeFailed } : {}),
    ...(params.onReceiveEnded != null ? { onReceiveEnded: params.onReceiveEnded } : {}),
  })

  const appEventHandlers = new Map<string, BusHandlerMaps['events']>()
  for (const [name, protocol] of Object.entries(protocols)) {
    appEventHandlers.set(
      name,
      adaptBusHandlers({ protocol, handlers: handlers[name] as Record<string, unknown>, suppress })
        .events,
    )
  }

  const lane = createPeerLane({
    state,
    host: params,
    recoveryBlock: () => recovery.recoveryBlock(),
    healIfRequested: () => recovery.healIfRequested(),
  })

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
    ...(appCursorStore != null ? { appCursorStore } : {}),
    ...(onAppWindowPruned != null ? { onAppWindowPruned } : {}),
    ...(params.onAppDeliveryStalled != null
      ? {
          onAppDeliveryStalled: (event: AppDeliveryStalled) => {
            lane.post(() => {
              if (!state.disposed)
                notifyHost((value) => params.onAppDeliveryStalled?.(value), event)
            })
          },
        }
      : {}),
    ...(params.onAppDeliveryResumed != null
      ? {
          onAppDeliveryResumed: (event: AppDeliveryResumed) => {
            const notify = () => {
              if (!state.disposed)
                notifyHost((value) => params.onAppDeliveryResumed?.(value), event)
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
  const armAppPull = (delay: number): void => {
    if (state.disposed || appPullActive || appPullTimer != null) return
    appPullTimer = setTimeout(() => {
      appPullTimer = undefined
      if (state.disposed) return
      appPullActive = true
      state.appPullNeeded = false
      const waiters = [...appPullWaiters]
      let retryDelay = 0
      void (async () => {
        try {
          await ready
          if (state.disposed) return
          await lane.runSerial(async () => {
            if (await replayJournal()) await rebuildEpoch()
            if (!(await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
              throw new Error('app pull is waiting for the ledger')
            }
            await commitWalk.reconcileCommits()
          })
          await recovery.healIfRequested()
          state.appPullBackoff = 1000
          for (const resolve of waiters) {
            appPullWaiters.delete(resolve)
            resolve()
          }
        } catch {
          state.appPullNeeded = true
          retryDelay = state.appPullBackoff
          state.appPullBackoff = Math.min(state.appPullBackoff * 2, 60_000)
        } finally {
          appPullActive = false
          if (state.appPullNeeded && !state.disposed) {
            armAppPull(appPullRetryNow ? 0 : retryDelay)
            appPullRetryNow = false
          }
        }
      })()
    }, delay)
  }
  const requestAppPull = (): void => {
    state.appPullNeeded = true
    armAppPull(0)
  }
  const retryAppPull = (): void => {
    if (state.disposed) return
    state.appPullBackoff = 1000
    state.appPullNeeded = true
    if (appPullTimer != null) {
      clearTimeout(appPullTimer)
      appPullTimer = undefined
    }
    appPullRetryNow = appPullActive
    armAppPull(0)
  }

  const epochRuntime = createEpochRuntime<Protocols>({
    get member() {
      if (state.hubIdentity == null) return undefined
      const manager = state.proofs
      const active = state.lifecycle
      if (manager == null || active == null)
        throw new HubActivationError({
          phase: 'configuration',
          cause: 'Missing anchored lifecycle',
        })
      return {
        resolve: resolveTopic,
        prepare: async (tag: string) => {
          await state.bindings?.prepare({ tag, historical: false })
        },
        sealingState: async () => {
          const position = await manager.position()
          return { nodeID: position.nodeID, epoch: position.epoch, handle: state.handleGeneration }
        },
        assertPublishing: assertMemberPublishing,
        waitForPublishing: () => active.waitForPublishing(),
      }
    },
    boundary,
    mux,
    crypto,
    localDID,
    protocols,
    handlers,
    suppress,
    runtime: platformRuntime,
    appLogRetentionSeconds,
    anchor: () => state.anchor,
    sealBarrier: () => state.sealBarrier,
    sealError: () => state.sealError,
    isDisposed: () => state.disposed,
    note: ({ name, topicID, message, failure }) =>
      appLane.note({ name, topicID, message, failure }),
    requestAppPull: () =>
      new Promise<void>((resolve) => {
        if (state.disposed) {
          resolve()
          return
        }
        appPullWaiters.add(resolve)
        requestAppPull()
      }),
  })
  const { buildEpoch, teardownEpoch, rebuildEpoch, epochSettled, surfaceFor, sealForSegment } =
    epochRuntime

  const initAppDelivery = (): void => {
    state.appOutboxAcceptance =
      mls == null
        ? undefined
        : createAppOutboxAcceptance({
            outbox: params.appOutbox,
            limit: params.appOutboxLimit,
            admission: () => mls.sendAdmission(),
          })

    state.logDelivery =
      state.appOutboxAcceptance == null || mls == null
        ? undefined
        : createLogDelivery({
            monotonicNow,
            queue: state.appOutboxAcceptance,
            ready: async () => {
              await ready
              if (commitLane.heldJournalID() != null) {
                await lane.runSerial(async () => {
                  if (await replayJournal()) await rebuildEpoch()
                })
              }
            },
            floor: () => state.floor,
            held: () =>
              commitLane.logSendsHeld() ||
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
                await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs)
                await commitWalk.reconcileCommits()
              })
              await recovery.healIfRequested()
            },
            heal: async () => {
              state.healRequested = true
              await recovery.healIfRequested()
            },
            seal: async (entry) => {
              while (true) {
                const at = state.anchor
                const frame = await sealForSegment({
                  name: entry.protocol,
                  bytes: entry.data,
                  intent: 'log',
                })
                const epoch = crypto.frameEpoch(frame.payload)
                const snapshot = state.floor
                const admission = mls.sendAdmission()
                if (state.anchor !== at || state.sealBarrier != null || snapshot.epoch !== epoch)
                  continue
                if (state.sealError != null) throw state.sealError
                if (!admission.admissible || admission.epoch !== epoch) {
                  throw new Error('Application admission snapshot moved')
                }
                return { ...frame, floor: snapshot }
              }
            },
            put: (entry) => params.appOutbox.put(entry),
            publish: (frame) => {
              if (commitLane.logSendsHeld()) return null
              const { promise: completion, resolve: settle } = defer<void>()
              commitLane.logSubmissions.add(completion)
              const finish = (): void => {
                commitLane.logSubmissions.delete(completion)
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
            remove: (seq) => params.appOutbox.remove(seq),
            clear: () => params.appOutbox.clear(),
            cleared: (notice) => notifyHost(params.onAppOutboxCleared, notice),
            deliveredWindowMs: appLogRetentionSeconds * 1000,
            deliveredLimit: params.appOutboxLimit,
          })
  }

  let disposePromise: Promise<void> | undefined
  const assertLive = (): void => {
    if (state.disposed) throw new PeerDisposedError('Peer is disposed')
  }

  const appliedByEpoch = new Map<number, AppliedCommit & { confirmationEpoch?: number }>()

  const abandoned = new Map<string, Uint8Array>()
  const commitCursor = createCommitCursor({
    state,
    host: params,
    logSource,
    abandoned,
  })
  const reportedBlocks = new Map<string, string | null>()
  const isStranded = () => state.walker?.isStranded() ?? state.stranded

  const owed = createOwedIntent({
    state,
    host: params,
    reportedBlocks,
    assertLive: () => assertLive(),
    blockRecovery: (error, source) => recovery.blockRecovery(error, source),
  })

  const handshakes = createPeerRendezvous({
    state,
    host: params,
    lane,
    mux,
    appliedByEpoch,
    localDID,
    monotonicNow,
    getReplyDelayMs,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    ready: () => ready,
    replayJournal: () => replayJournal(),
    rebuildEpoch,
    reconcileCommits: () => commitWalk.reconcileCommits(),
    isStranded,
  })
  const ledgerBootstrap = createLedgerBootstrap({
    state,
    host: params,
    lane,
    mux,
    handshakes,
    owed,
    newPublishID,
    monotonicNow,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    ready: () => ready,
    replayJournal: () => replayJournal(),
    rebuildEpoch,
    healIfRequested: () => recovery.healIfRequested(),
    pullCommits: () => commitWalk.pullCommits(),
    repairRejoin: () => repairRejoin(),
    assertLive,
    requestAppPull,
  })

  const anchorRotation = createAnchorRotation({
    state,
    host: params,
    mux,
    appLane,
    commitCursor,
    owed,
    slots,
    localDID,
    appLogRetentionSeconds,
    assertLive,
  })

  const commitWalk = createCommitWalk({
    state,
    host: params,
    mux,
    lane,
    appLane,
    commitCursor,
    handshakes,
    anchorRotation,
    epochRuntime,
    appliedByEpoch,
    abandoned,
    localDID,
    rebuildEpoch,
    armLedgerRetry: ledgerBootstrap.armLedgerRetry,
    armAppPull,
    isAppPullActive: () => appPullActive,
  })

  const onCommitDelivery = (_message: StoredMessage, ack: () => void): void => {
    ack()
    void ready
      .then(() => {
        if (state.disposed) return
        return lane.runSerial(async () => {
          if (state.disposed) return
          const replayed = await replayJournal()
          if (
            mls != null &&
            (await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs))
          ) {
            await ledgerBootstrap.finalizeBootstrap(mls)
          }
          if (state.disposed) return
          const pulled = await commitWalk.pullCommits()
          if (!state.disposed && (replayed || pulled)) await rebuildEpoch()
        })
      })
      .catch(() => {})
      .then(() => recovery.healIfRequested())
  }

  const installControlListeners = ({
    commitTopicID,
    rendezvousTopicID,
  }: {
    commitTopicID: string
    rendezvousTopicID: string
  }): void => {
    state.commitUnsubscribe = mux.onInbound({
      topicID: commitTopicID,
      listener: onCommitDelivery,
      options: {
        retention: commitLogRetentionSeconds,
      },
    })
    state.rendezvousUnsubscribe ??= mux.onInbound({
      topicID: rendezvousTopicID,
      listener: handshakes.onRendezvousMessage,
    })
  }

  const initControlLanes = async (): Promise<void> => {
    if (mls == null) return
    const recoverySecret = await mls.exportRecoverySecret()
    if (state.disposed) return
    state.commitTopicID = commitTopic(recoverySecret)
    state.rendezvousTopicID = rendezvousTopic(recoverySecret)
    installControlListeners({
      commitTopicID: state.commitTopicID,
      rendezvousTopicID: state.rendezvousTopicID,
    })
    await lane
      .runSerial(async () => {
        if (state.disposed) return
        await commitCursor.qualifyCommitCursor()
        if (state.disposed || state.anchorRecoveryPending) return
        if (await replayJournal()) await rebuildEpoch()
        if (state.disposed) return
        const ledgerReady = await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs)
        if (state.disposed) return
        if (ledgerReady) {
          await ledgerBootstrap.finalizeBootstrap(mls)
          if (state.disposed) return
        }
        await commitWalk.pullCommits()
      })
      .catch(() => {})
  }

  const commitLane = createCommitLane({
    state,
    host: params,
    boundary,
    lane,
    mux,
    owed,
    commitCursor,
    anchorRotation,
    commitWalk,
    ledgerBootstrap,
    appliedByEpoch,
    newPublishID,
    monotonicNow,
    recoveryTimeoutMs,
    commitDeadlineMs,
    ready: () => ready,
    replayJournal: () => replayJournal(),
    rebuildEpoch,
    healIfRequested: () => recovery.healIfRequested(),
    assertLive,
    recoveryBlock: () => recovery.recoveryBlock(),
    isStranded,
  })

  const recoveryRecord = createRecoveryRecord({
    state,
    mux,
    owed,
    commitCursor,
    anchorRotation,
    commitLane,
    abandoned,
    appliedByEpoch,
    reportedBlocks,
    assertLive,
    recoveryBlock: () => recovery.recoveryBlock(),
    clearRecoveryRetry: () => recovery.clearRecoveryRetry(),
    blockRecovery: (error, source) => recovery.blockRecovery(error, source),
  })

  const replayJournal = async (): Promise<boolean> => {
    const replayed = await commitLane.replayCommitJournal()
    if (state.disposed || mls == null || state.commitTopicID == null) return replayed
    const adopted = await recoveryRecord.reconcileRecoveryRecord({
      port: mls,
      commits: state.commitTopicID,
      recoveryJournal,
    })
    await owed.settleHeldEntries({ port: mls })
    return replayed || adopted
  }

  const repairRejoin = async (): Promise<void> => {
    if (state.disposed || state.awaitingBootstrap == null) return
    if (mls != null) await anchorRotation.resolveAnchorRotation({ port: mls })
    if (state.disposed) return
    if (state.rejoinRuntimeNeedsBuild) {
      await rebuildEpoch()
      if (state.disposed) return
      state.rejoinRuntimeNeedsBuild = false
    }
  }

  const recovery = createRecovery({
    state,
    host: params,
    rawMLS,
    boundary,
    lane,
    mux,
    owed,
    handshakes,
    ledgerBootstrap,
    anchorRotation,
    commitWalk,
    commitLane,
    recoveryRecord,
    appliedByEpoch,
    abandoned,
    reportedBlocks,
    localDID,
    newPublishID,
    monotonicNow,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    ready: () => ready,
    replayJournal,
    rebuildEpoch,
    requestAppPull,
    assertLive,
    isStranded,
  })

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

  const composeAnchored = async (group: HubGroupIdentity): Promise<void> => {
    if (
      mls == null ||
      commitLane.journal == null ||
      slots == null ||
      params.adoptionObligations == null ||
      params.appOutbox == null ||
      recoveryJournal == null
    )
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Anchored peers require durable MLS stores and adoption obligations',
      })
    const port = mls
    const commitJournal = commitLane.journal
    const slotQueue = slots
    const obligations = params.adoptionObligations
    const recoveryRecords: RecoveryJournal = {
      get: () => recoveryJournal.get(),
      put: (record) => recoveryJournal.put(record),
      markPublished: (record) => recoveryJournal.markPublished(record),
      markAbandoned: (record) => recoveryJournal.markAbandoned(record),
      clear: (publishID) => recoveryJournal.clear(publishID),
      abandoned: () => recoveryJournal.abandoned(),
      forgetAbandonedBefore: (record) => recoveryJournal.forgetAbandonedBefore(record),
      getIntent: () => owed.readIntentBytes(),
      putIntent: (bytes) => owed.updateIntent(recoveryJournal, () => decodeOwedIntent(bytes)),
      clearIntent: () => owed.updateIntent(recoveryJournal, () => null),
    }
    state.commitTopicID = group.commitTopicID
    state.rendezvousTopicID = group.rendezvousTopicID
    const manager = createHubProofManager({
      identity: group,
      crypto,
      hub,
      slots: slotQueue,
      localDID,
      now: platformRuntime.now,
      signal: abort.signal,
      exportRecoverySecret: async () => port.exportRecoverySecret(),
    })
    state.proofs = manager
    const admission = createRegistrationCoordinator({
      identity: group,
      mls: port,
      crypto,
      chain: () => hub.chain,
      store: params.registrationStore,
      signal: abort.signal,
    })
    const topicBindings = createTopicBindings({
      source: logSource,
      identity: group,
      hub,
      proofs: manager,
      localDID,
      installedStatus,
      onRefusal: () => state.watcher?.trigger(),
      loadTrustedCursor: async (key) => (await appCursorStore?.load(key)) ?? null,
      onRollback: (position) =>
        notifyHost(params.onSecurityNotice, {
          groupID: group.commitTopicID,
          kind: 'rollbackSuspected',
          ...position,
        }),
      signal: abort.signal,
    })
    state.bindings = topicBindings
    const prepare = async () => {
      await topicBindings.prepare({ tag: group.commitTag, historical: true })
      await topicBindings.prepare({ tag: group.rendezvousTag, historical: true })
      const status = await installedStatus()
      if (status.state !== 'live') return
      for (const name of Object.keys(protocols))
        await topicBindings.prepare({
          tag: protocolTopic({
            secret: state.anchor.secret,
            epoch: state.anchor.epoch,
            protocol: name,
          }),
          historical: false,
        })
      await topicBindings.prepare({
        tag: inboxTopic({
          secret: state.anchor.secret,
          epoch: state.anchor.epoch,
          memberDID: localDID,
        }),
        historical: false,
      })
    }
    const incoming = createAnchoredCommitWalker({
      source: logSource,
      identity: group,
      mux,
      mls: port,
      outbox: params.appOutbox,
      proofs: manager,
      bindings: topicBindings,
      watcher: {
        replace: (position) => state.watcher?.replace(position),
        trigger: () => state.watcher?.trigger(),
        check: installedStatus,
        dispose: () => state.watcher?.dispose(),
        drained: async () => {
          await state.watcher?.drained()
        },
      },
      drain: () => appLane.deliver(),
      apply: async (message) => {
        const frame = decodeHandshakeFrame(message.payload)
        if (frame.version !== HANDSHAKE_VERSION || frame.kind !== HANDSHAKE_KIND.commit)
          throw new Error('Invalid anchored commit frame')
        const commitFrame = decodeCommitFrame(frame.payload)
        const position = asLogPosition(message.sequenceID)
        const digest = digestAppliedCommit(commitFrame.commit)
        const header = await port.readCommitHeader(commitFrame.commit)
        const epochBefore = await port.readEpoch()
        const resolvers = createCommitEntryResolvers({
          sealedEntries: commitFrame.sealedEntries,
          openEntries: crypto.openEntries,
        })
        const result = await anchorRotation.advanceHandle({
          port,
          identity: {
            epochAfter: (header?.epoch ?? epochBefore) + 1,
            forced: header?.external === true,
            advance: digest,
          },
          floorPosition: position,
          ratchet: async () => {
            const applied = await port.processCommit({
              commit: commitFrame.commit,
              ...(message.transition == null
                ? {}
                : { transition: { ...message.transition, topicID: message.topicID } }),
              context: { senderDID: message.senderDID, ...resolvers },
            })
            if (header?.external) {
              if (applied.advanced)
                handshakes.recordCommitOutcome(position, {
                  kind: 'applied',
                  commitDigest: digest,
                  ...(await port.confirmationKey({ position, commitDigest: digest })),
                })
              else
                handshakes.recordCommitOutcome(position, {
                  kind: 'refused',
                  commitDigest: digest,
                  reason: applied.refusal ?? 'invalid',
                })
            }
            return applied
          },
        })
        if (result.advanced) appliedByEpoch.set(epochBefore, { sequenceID: position, digest })
        return result
      },
      afterAdvance: prepare,
      onError: (error) => notifyHost(params.onError, { error, trigger: 'adoptedRotation' }),
      signal: abort.signal,
    })
    state.walker = incoming
    state.refreshCommitReplay = async () => {
      await manager.proveInstalled()
    }
    const activateRuntime = async () => {
      if (state.commitUnsubscribe == null)
        installControlListeners({
          commitTopicID: group.commitTopicID,
          rendezvousTopicID: group.rendezvousTopicID,
        })
      await restorePending()
      await rebuildEpoch()
    }
    const active = createAnchoredLifecycle({
      identity: group,
      hub,
      registration: {
        drained: admission.drained,
        verify: async () => {
          const result = await admission.verify()
          await hub.subscribe({
            subscriberDID: localDID,
            topicID: group.rendezvousTopicID,
            requireBound: group.chainID,
          })
          if (state.rendezvousUnsubscribe == null)
            state.rendezvousUnsubscribe = mux.onInbound({
              topicID: group.rendezvousTopicID,
              listener: handshakes.onRendezvousMessage,
              options: { requireBound: group.chainID },
            })
          return result
        },
      },
      proofs: manager,
      slots: slotQueue,
      coordinator: () => {
        const next = createAdoptionCoordinator({
          groupID: group.commitTopicID,
          genesisKey: { alg: 'Ed25519', bytes: group.anchor.genesisKey },
          obligations,
          journal: commitJournal,
          mls: port,
          chain: () => hub.chain,
          runInLane: lane.runSerial,
          replayJournal: async () => {
            await replayJournal()
          },
          catchUp: async () => {
            await incoming.walk()
            return incoming.isStranded() ? 'stranded' : 'complete'
          },
          readProved: async () => (await slotQueue.load())?.proved ?? null,
          signer: params.controllerSigner,
          onSecurityNotice: params.onSecurityNotice,
          onError: params.onError,
          signal: abort.signal,
        })
        state.coordinator = next
        return next
      },
      watcher: () => {
        const next = createInstalledNodeWatcher({
          identity: group,
          chain: () => hub.chain,
          onStatus: (status) => {
            if (status.state === 'superseded') state.lifecycle?.catchUp(status)
            if (status.state === 'dead')
              void state.lifecycle?.check({ trigger: 'adoptedRotation' }).catch(() => {})
          },
          onError: (error) => notifyHost(params.onError, { error, trigger: 'timer' }),
          signal: abort.signal,
        })
        state.watcher = next
        return next
      },
      runInLane: lane.runSerial,
      replayJournal: async () => {
        await replayJournal()
      },
      prepare,
      activate: activateRuntime,
      onSecurityNotice: params.onSecurityNotice,
      onError: params.onError,
      signal: abort.signal,
    })
    state.lifecycle = active
    state.recoveryFlow = createAnchoredRecoveryFlow({
      runInLane: lane.runSerial,
      mls: port,
      journal: recoveryRecords,
      walker: incoming,
      proofs: manager,
      mux,
      commitTopicID: group.commitTopicID,
      signal: abort.signal,
      publish: async (record) => ({
        position: (await (await recoveryRecord.recoveryPublish(record, group.commitTopicID))())
          .sequenceID,
      }),
      confirm: async ({ record, pending, key }) => {
        const verified = await port.verifyRecoveryRequest(record.attempt.request)
        if (verified == null || record.position == null)
          throw new Error('Invalid recovery confirmation request')
        const position = record.position
        const outcome = await waitForRecoveryConfirmation({
          monotonicNow,
          port,
          pending,
          groupID: verified.groupID,
          requestID: record.attempt.requestID,
          position: record.position,
          commitDigest: toB64U(record.identity),
          key,
          deadline: monotonicNow() + recoveryDeadlineMs,
          timeoutMs: recoveryTimeoutMs,
          waiters: handshakes.confirmationWaiters,
          send: () =>
            mux.publish({
              topicID: group.rendezvousTopicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryConfirmRequest,
                payload: encodeRecoveryConfirmRequest({
                  requestID: record.attempt.requestID,
                  request: record.attempt.request,
                  position,
                  commitDigest: toB64U(record.identity),
                }),
              }),
            }),
        })
        state.recoveryConfirmation = outcome
        return outcome
      },
      reconcileIntent: async (record) => {
        await owed.updateIntent(recoveryJournal, (current) =>
          mergeOwedIntent({
            current,
            awaiting: {
              publishID: record.publishID,
              attemptID: record.attempt.requestID,
              trigger: 'automatic',
              entries: state.inFlightEntries ?? current?.inFlight ?? [],
            },
          }),
        )
      },
      adopt: async (pending) => {
        await anchorRotation.advanceHandle({
          port,
          ratchet: () => pending.onAccepted(),
          identity: {
            epochAfter: pending.epoch,
            forced: true,
            recovery: true,
            advance: digestAppliedCommit(pending.commit),
          },
        })
        state.stranded = false
        state.anchorRecoveryPending = false
      },
      prepare,
      checkLifecycle: () => active.checkInLane({ trigger: 'adoptedRotation' }),
      buildRuntime: activateRuntime,
      requestFresh: async () => {
        state.recoveryFreshRequested = true
        state.healRequested = true
        if (state.activeRecovery == null) recovery.retryRecovery()
      },
      requestKeyExpired: (record) =>
        state.recoveryRequestKey?.requestID === record.attempt.requestID &&
        monotonicNow() >= state.recoveryRequestKey.expiresAt,
    })
    state.anchoredCommit = createAnchoredCommitLane({
      onLost: (entry) => {
        state.lostCommit =
          entry.kind === 'ledger'
            ? { kind: 'ledger', tokens: entry.bodies, journal: entry.journal }
            : { kind: entry.kind, journal: entry.journal }
      },
      identity: group,
      localDID,
      hub,
      mls: port,
      journal: commitJournal,
      obligations,
      proofs: manager,
      installedStatus,
      prepareAfterAdvance: async () => {
        await incoming.replace()
        await prepare()
      },
      checkInLane: (request) => {
        if (state.coordinator == null)
          throw new HubActivationError({ phase: 'proof', cause: 'Missing adoption coordinator' })
        return state.coordinator.checkInLane(request)
      },
      signal: abort.signal,
    })
  }

  const configured = (async () => {
    await assertPeerAnchorConfiguration({ crypto, mls })
    if (
      params.hubStoreID != null &&
      (hub.info == null ||
        hub.connectionGate == null ||
        hub.connectionGate.expectedStoreID !== params.hubStoreID)
    )
      throw new HubActivationError({
        phase: 'configuration',
        cause: 'Hub store expectation requires matching info and connection gate',
      })
    if (mls != null) {
      state.hubIdentity = await readHubIdentity({ mls })
      if (state.hubIdentity != null) {
        if (hub.chain == null || params.adoptionObligations == null)
          throw new HubActivationError({
            phase: 'configuration',
            cause: 'Anchored peers require chain capability and obligations',
          })
        transport = wrapAnchoredHub(boundary, hostHub)
      }
    }
    if (state.disposed) return
    state.recoverySession = newPublishID()
    mux.start()
    initAppDelivery()
  })()
  const ready = (async () => {
    await configured
    if (state.disposed) return
    if (state.hubIdentity != null) await composeAnchored(state.hubIdentity)
    if (state.disposed) return
    if (mls != null) {
      await owed.loadIntent()
    }
    await commitLane.journal?.get()
    const stored = await slots?.load()
    if (state.disposed) return
    if (stored != null) {
      state.anchor = stored.anchor
      state.anchorPending = stored.pending
      if (mls != null) await anchorRotation.resolveAnchorRotation({ port: mls, initial: true })
    } else {
      await anchorRotation.captureAnchor()
    }
    if (state.disposed) return
    if (state.lifecycle != null) {
      await state.lifecycle.check({ trigger: 'startup' }).catch((error) => {
        if (params.mls != null) notifyHost(params.onError, { error, trigger: 'startup' })
      })
      return
    }
    await restorePending()
    if (state.disposed) return
    await initControlLanes()
    if (state.disposed) return
    await buildEpoch()
    if (state.disposed) return
    if (state.anchorRecoveryPending) return
    if (crypto.pending != null) {
      try {
        await lane.runSerial(async () => {
          if (state.disposed) return
          if (await replayJournal()) await rebuildEpoch()
          if (state.disposed) return
          await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs)
          if (state.disposed) return
          await commitWalk.reconcileCommits()
        })
      } catch {
        if (state.disposed) return
        state.appPullNeeded = true
        armAppPull(state.appPullBackoff)
      }
    }
  })()
  const settled = ready.catch(() => {})
  void settled.then(() => {
    state.logDelivery?.trigger()
    void recovery.healIfRequested()
  })
  const withReady = async <T>(fn: () => T | Promise<T>): Promise<T> => {
    await ready
    assertLive()
    return fn()
  }
  const withEpoch = <T>(fn: () => T | Promise<T>): Promise<T> =>
    withReady(async () => {
      await epochSettled()
      assertLive()
      return fn()
    })
  const epochOrAbort = async (signal: AbortSignal | undefined): Promise<'ready' | 'aborted'> => {
    if (signal == null) {
      await ready
      await epochSettled()
      return 'ready'
    }
    if (signal.aborted) return 'aborted'
    const live = ready.then(() => epochSettled())
    let onAbort: (() => void) | undefined
    const aborted = new Promise<'aborted'>((resolve) => {
      onAbort = () => resolve('aborted')
      signal.addEventListener('abort', onAbort, { once: true })
    })
    try {
      return await Promise.race([live.then(() => 'ready' as const), aborted])
    } finally {
      if (onAbort != null) signal.removeEventListener('abort', onAbort)
    }
  }

  const protocolMethod: GroupPeer<Protocols>['protocol'] = (name) => {
    const key = String(name)
    return {
      dispatch: async (prc, config) => {
        await configured
        assertLive()
        const protocol = protocols[key]
        if (protocol == null) throw new Error(`Unknown protocol: ${key}`)
        if (
          state.appOutboxAcceptance != null &&
          retentionOf({ protocol, procedureName: prc }) === 'log'
        ) {
          await state.appOutboxAcceptance.accept({
            protocol: key,
            prc,
            data: encodeEventFrame({ prc, data: config?.data ?? {} }),
          })
          state.logDelivery?.trigger()
          return
        }
        return withEpoch(() => surfaceFor(key).dispatch(prc, config))
      },
      request: (prc, config) => withEpoch(() => surfaceFor(key).request(prc, config)),
      gather: async (prc, config) => {
        const outcome = await epochOrAbort(config?.signal)
        assertLive()
        if (outcome === 'aborted') return []
        return surfaceFor(key).gather(prc, config)
      },
      to: (memberDID) => withEpoch(() => surfaceFor(key).to(memberDID)),
    } as ProtocolSurface<Protocols[typeof name]>
  }

  return {
    reconcileAdoptions: () =>
      withReady(() => state.lifecycle?.reconcileAdoptions() ?? { state: 'ready', pending: 0 }),
    protocol: protocolMethod,
    retryAppDelivery: async (topicID) => {
      if (state.disposed) return
      appLane.retryDelivery(topicID)
      retryAppPull()
    },
    dropAppFrame: async ({ topicID, position }) => {
      await ready
      assertLive()
      await lane.runSerial(async () => {
        assertLive()
        await appLane.dropFrame(topicID, position)
        assertLive()
        if (await replayJournal()) await rebuildEpoch()
        await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs)
        await commitWalk.reconcileCommits()
      })
      await recovery.healIfRequested()
      assertLive()
    },
    commit: commitLane.commit,
    replay: commitLane.replay,
    recover: recovery.recover,
    resync: async () => {
      await ready
      assertLive()
      if (state.lifecycle != null) await state.lifecycle.check({ trigger: 'reconnect' })
      else await lane.runSerial(() => rebuildEpoch())
      assertLive()
    },
    anchorEpoch: () => state.anchor.epoch,
    reauthorize: () => {
      if (state.lifecycle != null)
        void state.lifecycle.check({ trigger: 'reconnect' }).catch(() => {})
      mux.rearmRefusedTopics()
    },
    drained: () => {
      if (disposePromise == null)
        return Promise.reject(new Error('Call dispose() before drained()'))
      return boundary.drained(
        (async () => {
          await disposePromise
          await lane.tail()
          await state.lifecycle?.drained()
          await state.recoveryFlow?.drained()
          await state.walker?.drained()
          await state.bindings?.drained()
          await slots?.drained()
        })(),
      )
    },
    dispose: () => {
      if (disposePromise != null) return disposePromise
      state.disposed = true
      abort.abort()
      state.lifecycle?.dispose()
      state.sealError = new PeerDisposedError('Peer is disposed')
      anchorRotation.finishSealBarrier()
      state.appOutboxAcceptance?.close()
      state.logDelivery?.close()
      recovery.clearRecoveryRetry()
      commitLane.discardPendingCommits()
      recovery.discardRecoveries()
      boundary.close()
      abortPendingRestore?.()
      if (pendingRestoreTimer != null) clearTimeout(pendingRestoreTimer)
      appLane.dispose()
      if (appPullTimer != null) clearTimeout(appPullTimer)
      ledgerBootstrap.clearRetry()
      appPullTimer = undefined
      for (const resolve of appPullWaiters) resolve()
      appPullWaiters.clear()
      mux.suspendPublishing()
      ledgerBootstrap.finishGathers()
      handshakes.closeConfirmations()
      disposePromise = (async () => {
        await Promise.race([settled, pendingRestoreAborted])
        await Promise.allSettled([...ledgerBootstrap.inFlightBootstraps])
        state.commitUnsubscribe?.()
        state.rendezvousUnsubscribe?.()
        handshakes.closeRequests()
        const disposeErrors: Array<unknown> = []
        try {
          await teardownEpoch()
        } catch (error) {
          disposeErrors.push(error)
        }
        try {
          await mux.dispose()
        } catch (error) {
          disposeErrors.push(error)
        }
        epochRuntime.releaseInboxLane()
        if (disposeErrors.length === 1) throw disposeErrors[0]
        if (disposeErrors.length > 1) throw new AggregateError(disposeErrors, 'Peer dispose failed')
      })()
      return disposePromise
    },
  }
}
