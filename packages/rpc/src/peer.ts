import type { ProtocolDefinition } from '@enkaku/protocol'
import { normalizeDID } from '@kokuin/token'
import { defaultJitter, encodeEventFrame } from '@kumiai/broadcast'
import { type ChainNodeStatus, getHubErrorReason, type StoredMessage } from '@kumiai/hub-protocol'
import type { LogHub } from '@kumiai/hub-tunnel'
import { fromB64U } from '@sozai/codec'
import { hasCategory } from '@sozai/error'
import { getReporter } from '@sozai/log'
import { createRuntime, getScheduler } from '@sozai/runtime'

import { RollbackSuspectedError } from './adoption-errors.js'
import { requestedNodes, validateInfo } from './adoption-validation.js'
import { createAnchorSlotQueue } from './anchor-slot.js'
import type { AppliedCommit } from './classify.js'
import { createClosedLog, createLogClosure } from './closed-log.js'
import { HubActivationError, LogClosedError, PeerDisposedError } from './errors.js'
import { createHostBoundary, wrapAnchoredHub, wrapPeerHost } from './host-boundary.js'
import { assertPeerAnchorConfiguration, readHubIdentity } from './hub-activation.js'
import { createHubMux, type HubMux } from './hub-mux.js'
import { hubPublicationProof } from './hub-proof.js'
import { createAnchorRotation } from './peer-anchor-rotation.js'
import { createAnchored } from './peer-anchored.js'
import { createAppDelivery } from './peer-app-delivery.js'
import { createCatchUp } from './peer-catch-up.js'
import { createCommitCursor } from './peer-commit-cursor.js'
import { createCommitLane } from './peer-commit-lane.js'
import { createCommitWalk } from './peer-commit-walk.js'
import { createEpochRuntime } from './peer-epoch.js'
import { createPeerLane } from './peer-lane.js'
import { createLedgerBootstrap } from './peer-ledger-bootstrap.js'
import { createOwedIntent } from './peer-owed-intent.js'
import { createPeerPass } from './peer-pass.js'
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
import { commitTopic, rendezvousTopic } from './topic.js'
import { createTopicResolver } from './topic-resolver.js'
import { isUnansweredLookup } from './unanswered-lookup.js'

const report = getReporter(['kumiai', 'rpc'], '@kumiai/rpc')

export {
  type CommitCatchUp,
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
    protocols,
    handlers,
    suppress,
  } = params
  const abort = new AbortController()
  const state = createPeerState({ epoch: crypto.epoch() })
  const closure = createLogClosure({ state, isLogClosed: params.isLogClosed })
  const isLogClosed = closure.isClosed
  const logClosed = new AbortController()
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
  const forgetRefused = (topicID: string, error: unknown) => {
    if (!isUnansweredLookup(error)) state.bindings?.forget(topicID)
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
        forgetRefused(request.topicID, error)
        const reason = getHubErrorReason(error)
        if (reason === 'STALE_EPOCH' || reason === 'SUPERSEDED') state.watcher?.trigger()
        throw error
      }
    },
    subscribe: async (request) => {
      try {
        await transport.subscribe({
          ...request,
          ownerSignal: abort.signal,
          ...(state.hubIdentity == null ? {} : { requireBound: state.hubIdentity.chainID }),
          ...proofOptions(request.topicID),
        })
      } catch (error) {
        forgetRefused(request.topicID, error)
        throw error
      }
    },
    unsubscribe: (request) => transport.unsubscribe?.({ ...request, ownerSignal: abort.signal }),
    fetchTopic: async (request) => {
      try {
        return await transport.fetchTopic({
          ...request,
          ...(state.hubIdentity == null ? {} : { requireBound: state.hubIdentity.chainID }),
          ...proofOptions(request.topicID),
        })
      } catch (error) {
        forgetRefused(request.topicID, error)
        throw error
      }
    },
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
  const platformRuntime = createRuntime(params.runtime)
  const { getRandomID, monotonicNow } = platformRuntime
  const scheduler = getScheduler(params.runtime ?? platformRuntime).scope('group-peer', {
    disposeTimeoutMs: false,
  })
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
    answerTimeoutMs: recoveryDeadlineMs,
    ...(params.onSubscribeFailed != null ? { onSubscribeFailed: params.onSubscribeFailed } : {}),
    ...(params.onReceiveEnded != null ? { onReceiveEnded: params.onReceiveEnded } : {}),
  })

  const lane = createPeerLane({
    state,
    host: params,
    recoveryBlock: () => recovery.recoveryBlock(),
    healIfRequested: () => recovery.healIfRequested(),
    onOperationEnd: () => {
      closedLog.notice()
      pass.requestOwedRead()
    },
  })

  const appDelivery = createAppDelivery({
    state,
    host: params,
    lane,
    mux,
    logSource,
    localDID,
    monotonicNow,
    appLogRetentionSeconds,
    scheduler,
    resolveTopic,
    ready: () => ready,
    replayJournal: () => replayJournal(),
    rebuildEpoch: () => rebuildEpoch(),
    sealForSegment: (segment) => sealForSegment(segment),
    runPass: () => pass.runInLane(),
    healIfRequested: () => recovery.healIfRequested(),
    heldJournalID: () => commitLane.heldJournalID(),
    logSendsHeld: () => commitLane.logSendsHeld(),
    logSubmissions: () => commitLane.logSubmissions,
    isStranded: () => isStranded(),
    isLogClosed,
    logClosed: logClosed.signal,
  })
  const { appLane } = appDelivery
  const pass = createPeerPass({
    state,
    host: params,
    lane,
    monotonicNow,
    recoveryTimeoutMs,
    ready: () => ready,
    replayJournal: () => replayJournal(),
    rebuildEpoch: () => rebuildEpoch(),
    resolveAnchorRotation: (params) => anchorRotation.resolveAnchorRotation(params),
    isEpochOutdated: () => epochRuntime.isOutdated(),
    ensureLedger: (deadline) => ledgerBootstrap.ensureLedger(deadline),
    finalizeBootstrap: (port) => ledgerBootstrap.finalizeBootstrap(port),
    pullCommits: () => commitWalk.pullCommits(),
    healIfRequested: () => recovery.healIfRequested(),
    isAnchorRead: () => appLane.isAnchorRead(),
    isLogClosed,
  })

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
        checkRefusal: async ({ topicID, error }: { topicID: string; error: unknown }) => {
          const reason = getHubErrorReason(error)
          if (reason == null || reason === 'RATE_LIMITED') return
          try {
            await state.bindings?.guard(topicID)
          } catch (failure) {
            if (failure instanceof RollbackSuspectedError) throw failure
          }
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
    installed: () => ({
      anchor: state.anchor,
      epoch: crypto.epoch(),
      generation: state.handleGeneration,
    }),
    sealBarrier: () => state.sealBarrier,
    sealError: () => state.sealError,
    isDisposed: () => state.disposed,
    note: ({ name, topicID, message, failure }) =>
      appLane.note({ name, topicID, message, failure }),
    requestAppPull: pass.wait,
  })
  const { buildEpoch, teardownEpoch, epochSettled, surfaceFor, sealForSegment } = epochRuntime
  const rebuildEpoch = async (): Promise<void> => {
    try {
      await epochRuntime.rebuildEpoch()
    } catch (error) {
      pass.owe()
      throw error
    }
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
    whenCurrent: (run) => catchUp.whenCurrent(run),
    isStranded,
    isLogClosed,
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
    repairRejoin: () => repairRejoin(),
    isLogClosed,
    assertLive,
    requestAppPull: pass.request,
    owePass: pass.owe,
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
    isLogClosed,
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
    acceptRefused: (accepted) => commitLane.acceptRefused(accepted),
    localDID,
    isLogClosed,
    rebuildEpoch,
    owePass: pass.owe,
  })

  const onCommitDelivery = (_message: StoredMessage, ack: () => void): void => {
    ack()
    void ready
      .then(async () => {
        if (state.disposed) return
        if (await lane.runSerial(() => pass.runInLane())) await recovery.healIfRequested()
      })
      .catch(async (error: unknown) => {
        pass.failed(error)
        if (!state.bootstrapHealRequested) await recovery.healIfRequested()
      })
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
        if (isLogClosed()) return await closedLog.settle()
        await commitCursor.qualifyCommitCursor()
        if (state.disposed || state.anchorRecoveryPending) return
        await pass.runInLane({ buildsEpoch: false })
      })
      .catch(pass.failed)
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
    owePass: pass.owe,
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
    isLogClosed,
    assertLogOpen: closure.assertOpen,
    settleClosed: () => closedLog.settle(),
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

  let startUnsettled = false
  let isStartAnchorOwed = false
  const settlePendingAnchor = async (): Promise<void> => {
    if (mls == null) return
    startUnsettled = true
    await recoveryRecord.settlePendingAnchor({ port: mls, recoveryJournal })
    startUnsettled = false
    if (state.disposed) return
    await anchorRotation.resolveAnchorRotation({ port: mls, initial: true })
  }
  const settleStart = async (): Promise<void> => {
    if (!isStartAnchorOwed) return
    const stored = await slots?.load()
    assertLive()
    if (stored != null) {
      state.anchor = stored.anchor
      state.anchorPending = stored.pending
    }
    await settlePendingAnchor()
    assertLive()
    isStartAnchorOwed = false
    if (state.healRequested) lane.post(() => void recovery.healIfRequested())
  }

  const replayJournal = async (): Promise<boolean> => {
    if (isLogClosed()) return false
    await settleStart()
    const wasOutdated = epochRuntime.isOutdated()
    let isAdopted = await commitLane.replayCommitJournal()
    const isAdvanced = () => (isAdopted || !wasOutdated) && epochRuntime.isOutdated()
    if (state.disposed || mls == null || state.commitTopicID == null || isLogClosed())
      return isAdvanced()
    const isRecovered = await recoveryRecord.reconcileRecoveryRecord({
      port: mls,
      commits: state.commitTopicID,
      recoveryJournal,
    })
    if (isRecovered) isAdopted = true
    await owed.settleHeldEntries({ port: mls })
    return isAdvanced()
  }

  const repairRejoin = async (): Promise<void> => {
    if (state.disposed || state.awaitingBootstrap == null) return
    if (mls != null) await anchorRotation.resolveAnchorRotation({ port: mls })
    if (state.disposed) return
    if (epochRuntime.isOutdated()) {
      await rebuildEpoch()
      if (state.disposed) return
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
    owePass: pass.owe,
    scheduler,
    rebuildEpoch,
    requestAppPull: pass.request,
    assertLive,
    isStranded,
    isLogClosed,
    assertLogOpen: closure.assertOpen,
  })

  const closedLog = createClosedLog({
    state,
    host: params,
    isLogClosed,
    lane,
    appLane,
    commitLane,
    owed,
    recoveryRecord,
    ledgerBootstrap,
    ready: () => ready,
    rebuildEpoch,
    assertLive,
    stopLogUse: () => {
      logClosed.abort(new LogClosedError('The log of this peer is closed'))
      recovery.clearRecoveryRetry()
      pass.clear()
      pass.release()
      ledgerBootstrap.finishGathers()
      handshakes.closeLog()
    },
  })

  const catchUp = createCatchUp({
    state,
    host: params,
    lane,
    commitCursor,
    commitWalk,
    ledgerBootstrap,
    localDID,
    monotonicNow,
    recoveryTimeoutMs,
    configured: () => configured,
    ready: () => ready,
    replayJournal,
    rebuildEpoch,
    isEpochOutdated: epochRuntime.isOutdated,
    owePass: pass.owe,
    recoveryBlock: recovery.recoveryBlock,
    healIfRequested: recovery.healIfRequested,
    isLogClosed,
    assertLive,
  })

  const { composeAnchored } = createAnchored({
    state,
    host: params,
    hub,
    mux,
    lane,
    slots,
    owed,
    handshakes,
    anchorRotation,
    commitLane,
    recoveryRecord,
    recovery,
    appDelivery,
    pass,
    appLane,
    appliedByEpoch,
    abort,
    platformRuntime,
    scheduler,
    logSource,
    localDID,
    monotonicNow,
    recoveryTimeoutMs,
    recoveryDeadlineMs,
    installedStatus,
    installControlListeners,
    settleStart,
    replayJournal,
    rebuildEpoch,
  })

  const configure = async (): Promise<void> => {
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
        if (params.isLogClosed != null)
          throw new HubActivationError({
            phase: 'configuration',
            cause: 'Anchored peers do not support isLogClosed',
          })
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
    appDelivery.initAppDelivery()
    isConfigured = true
  }
  const start = async (): Promise<void> => {
    startUnsettled = false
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
      if (stored.pending?.cursor != null && state.hubIdentity == null && !isLogClosed()) {
        startUnsettled = true
        await commitCursor.qualifyCommitCursor()
        startUnsettled = false
        if (state.disposed) return
      }
      if (mls != null && stored.pending != null) {
        if (state.hubIdentity == null) await settlePendingAnchor()
        else isStartAnchorOwed = true
      }
    } else {
      await anchorRotation.captureAnchor()
    }
    if (state.disposed) return
    if (state.lifecycle != null) {
      await state.lifecycle.checkInBackground({ trigger: 'startup' })
      return
    }
    await appDelivery.restorePending()
    if (state.disposed) return
    if (isLogClosed()) appLane.retryDelivery()
    await initControlLanes()
    if (state.disposed) return
    await buildEpoch()
    if (state.disposed) return
    if (state.anchorRecoveryPending || isLogClosed()) return
    if (crypto.pending != null) {
      try {
        await lane.runSerial(() => pass.runInLane())
      } catch (error) {
        if (state.disposed) return
        pass.failed(error)
      }
    }
  }
  let isConfigured = false
  const startRetry = scheduler.alarm(
    () => {
      if (state.disposed) return
      if (!isConfigured) configured = configure()
      ready = start()
      watchStart()
    },
    { name: 'group-start-retry', keepAlive: true },
  )
  let startBackoff = 1000
  const startFailed = (error: unknown): void => {
    if (
      state.disposed ||
      state.hubIdentity != null ||
      state.commitTopicID != null ||
      (!startUnsettled && !hasCategory(error, 'unavailable', 'outcomeUnknown'))
    )
      return
    report('The start of a group failed and will be tried again.', error)
    startRetry.set(startBackoff)
    startBackoff = Math.min(startBackoff * 2, 60_000)
  }
  const watchStart = (): void => {
    void ready
      .then(
        () => true,
        (error: unknown) => {
          startFailed(error)
          return false
        },
      )
      .then((isStarted) => {
        state.logDelivery?.trigger()
        if (isStarted) void recovery.healIfRequested()
      })
  }
  let configured = configure()
  let ready = start()
  watchStart()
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
      request: async (prc, config) => {
        const timeoutMs = config?.timeoutMs
        if (timeoutMs == null) return withEpoch(() => surfaceFor(key).request(prc, config))
        const expiry = new AbortController()
        const timer = setTimeout(() => {
          expiry.abort(new Error(`Broadcast request "${prc}" timed out after ${timeoutMs}ms`))
        }, timeoutMs)
        try {
          const outcome = await epochOrAbort(expiry.signal)
          assertLive()
          if (outcome === 'aborted') throw expiry.signal.reason
          return await surfaceFor(key).request(prc, config, expiry.signal)
        } finally {
          clearTimeout(timer)
        }
      },
      gather: async (prc, config) => {
        const signal = config?.signal
        const timeoutMs = config?.timeoutMs
        if (timeoutMs == null) {
          const outcome = await epochOrAbort(signal)
          assertLive()
          return outcome === 'aborted' ? [] : surfaceFor(key).gather(prc, config)
        }
        if (signal?.aborted) {
          assertLive()
          return []
        }
        const expiry = new AbortController()
        const expire = () => expiry.abort()
        const timer = setTimeout(expire, timeoutMs)
        signal?.addEventListener('abort', expire, { once: true })
        try {
          const outcome = await epochOrAbort(expiry.signal)
          assertLive()
          if (outcome === 'aborted') return []
          return await surfaceFor(key).gather(prc, config, expiry.signal)
        } finally {
          clearTimeout(timer)
          signal?.removeEventListener('abort', expire)
        }
      },
      to: (memberDID) => withEpoch(() => surfaceFor(key).to(memberDID)),
    } as ProtocolSurface<Protocols[typeof name]>
  }

  return {
    isActivated: () =>
      !state.disposed &&
      state.recoverySession != null &&
      (state.lifecycle?.isPublishing() ?? state.hubIdentity == null),
    reconcileAdoptions: () =>
      withReady(() => state.lifecycle?.reconcileAdoptions() ?? { state: 'ready', pending: 0 }),
    protocol: protocolMethod,
    retryAppDelivery: async (topicID) => {
      if (state.disposed) return
      appLane.retryDelivery(topicID)
      pass.retryNow()
    },
    dropAppFrame: async ({ topicID, position }) => {
      await ready
      assertLive()
      const isComplete = await lane.runSerial(async () => {
        assertLive()
        await appLane.dropFrame(topicID, position)
        assertLive()
        return await pass.runInLane()
      })
      if (isComplete) await recovery.healIfRequested()
      assertLive()
    },
    commit: commitLane.commit,
    replay: commitLane.replay,
    catchUpCommits: catchUp.catchUpCommits,
    leaveLog: closedLog.leaveLog,
    recover: recovery.recover,
    releaseReenact: async (tokens) => {
      await ready
      assertLive()
      await owed.release(tokens)
    },
    resync: async () => {
      await ready
      assertLive()
      if (state.lifecycle != null) await state.lifecycle.check({ trigger: 'reconnect' })
      else await lane.runSerial(() => rebuildEpoch())
      assertLive()
    },
    anchorEpoch: () => state.anchor.epoch,
    reauthorize: () => {
      void state.lifecycle?.checkInBackground({ trigger: 'reconnect' })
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
      startRetry.clear()
      appDelivery.stopPendingRestore()
      appLane.dispose()
      pass.clear()
      pass.release()
      mux.suspendPublishing()
      ledgerBootstrap.finishGathers()
      handshakes.closeConfirmations()
      const stopped = scheduler.dispose()
      disposePromise = (async () => {
        await Promise.race([ready.catch(() => {}), appDelivery.pendingRestoreAborted])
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
        await stopped
        if (disposeErrors.length === 1) throw disposeErrors[0]
        if (disposeErrors.length > 1) throw new AggregateError(disposeErrors, 'Peer dispose failed')
      })()
      return disposePromise
    },
  }
}
