import type { ProtocolDefinition } from '@enkaku/protocol'
import type { SignedEvent } from '@kokuin/controller'
import { normalizeDID } from '@kokuin/token'
import { defaultJitter, encodeEventFrame } from '@kumiai/broadcast'
import {
  decodeHubStatement,
  decodeSignedHubStatement,
  deriveNodeID,
  encodeSignedHubStatement,
} from '@kumiai/hub-chain'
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
import type { AnchorSlot } from './anchor.js'
import { createAnchorSlotQueue } from './anchor-slot.js'
import { createAnchoredCommitLane } from './anchored-commit.js'
import { createAnchoredLifecycle } from './anchored-lifecycle.js'
import { createAnchoredRecoveryFlow } from './anchored-recovery-flow.js'
import { createAnchoredCommitWalker } from './anchored-walk.js'
import { type AppDeliveryResumed, type AppDeliveryStalled, createAppLane } from './app-lane.js'
import { type CommitCursor, createAppOutboxAcceptance } from './app-outbox.js'
import {
  type AppliedCommit,
  classifyCommit,
  digestAppliedCommit,
  UNKNOWN_FRAME_VERSION,
} from './classify.js'
import {
  CommitDeadlineError,
  type CommitJournal,
  isHeadMismatch,
  type JournalEntry,
  JournalEpochError,
  type LaneResult,
  type PendingCommit,
  RecoveryRequiredError,
} from './commit.js'
import {
  type CommitFrame,
  decodeCommitFrame,
  encodeCommitFrame,
  isUnsupportedCommitFrameVersion,
} from './commit-frame.js'
import {
  type AppliedRecovery,
  type GroupMLS,
  isMissingLedgerEntries,
  type PendingAppFrame,
  type ProcessCommitResult,
  type RecoveryVerdict,
  type RosterEntry,
} from './crypto.js'
import { asLogPosition, assertForwardPage, type LogPosition } from './cursor.js'
import { HubActivationError, PeerDisposedError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import { adaptBusHandlers, type BusHandlerMaps } from './handlers.js'
import {
  type DecodedHandshakeFrame,
  decodeHandshakeFrame,
  encodeHandshakeFrame,
  HANDSHAKE_KIND,
  HANDSHAKE_VERSION,
} from './handshake.js'
import {
  createHostBoundary,
  wrapAnchoredHub,
  wrapCommitBuild,
  wrapPeerHost,
  wrapPendingCommit,
  wrapPendingRecovery,
} from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import {
  assertPeerAnchorConfiguration,
  createRegistrationCoordinator,
  type HubGroupIdentity,
  readHubIdentity,
} from './hub-activation.js'
import { createHubMux, type HubMux } from './hub-mux.js'
import { createHubProofManager, hubPublicationProof } from './hub-proof.js'
import { createCommitEntryResolvers, sealCommitCompanion } from './ledger-entries.js'
import { checkedFetchResult, createLogDelivery } from './log-delivery.js'
import { createInstalledNodeWatcher } from './node-status.js'
import { createEpochRuntime } from './peer-epoch.js'
import { createPeerState, type RecoveryCandidate } from './peer-state.js'
import {
  DEFAULT_APP_LOG_RETENTION_SECONDS,
  DEFAULT_COMMIT_DEADLINE_MS,
  DEFAULT_COMMIT_LOG_RETENTION_SECONDS,
  DEFAULT_RECOVERY_DEADLINE_MS,
  DEFAULT_RECOVERY_JITTER_MS,
  DEFAULT_RECOVERY_TIMEOUT_MS,
  type GroupPeer,
  type GroupPeerCommitParams,
  type GroupPeerParams,
  type ProtocolSurface,
  type RecoveryEvent,
  type RecoveryFailureDetails,
  type RecoveryFailureReason,
  type RecoveryTrigger,
  type StrandConfidence,
  type StrandObservation,
} from './peer-types.js'
import { InstalledProofUnavailableError } from './proof-readiness.js'
import { retentionOf } from './protocol.js'
import {
  decodeLedgerReply,
  decodeLedgerRequest,
  decodeRecoveryConfirmRequest,
  decodeRecoveryReply,
  decodeRecoveryRequest,
  decodeRecoveryVerdict,
  encodeLedgerReply,
  encodeLedgerRequest,
  encodeRecoveryConfirmRequest,
  encodeRecoveryReply,
  encodeRecoveryRequest,
  encodeRecoveryVerdict,
  type RecoveryConfirmRequest,
} from './recovery.js'
import {
  type ConfirmationOutcome,
  type ConfirmationWaiter,
  confirmationTag,
  createRecoveryCache,
  type RecoveryCommitOutcome,
  waitForRecoveryConfirmation,
} from './recovery-confirmation.js'
import type { RecoveryJournal } from './recovery-journal.js'
import {
  classifyRecordSuccessor,
  mergeOwedIntent,
  type OwedEntriesIntent,
  type RecordSuccessor,
  recoveryAdoptionFingerprint,
  settleOwedIntent,
} from './recovery-journal.js'
import { publishDelegatedAttempt, RecoveryConsistencyError } from './recovery-publication.js'
import {
  decodeOwedIntent,
  encodeOwedIntent,
  encodeRecoveryAttempt,
  type OpenRecoveryRecord,
  openRecoveryRecord as openRecord,
  type RecoveryAttempt,
  RecoveryRecordError,
  recoveryIdentity,
} from './recovery-record.js'
import { detectLeafAdmission, detectRosterChange } from './roster.js'
import {
  APP_TOPIC_LABEL,
  commitTopic,
  inboxTopic,
  protocolTopic,
  rendezvousTopic,
} from './topic.js'
import { createTopicBindings } from './topic-bindings.js'
import { createTopicResolver } from './topic-resolver.js'

const MIN_RECOVERY_REQUEST_KEY_LIFETIME_MS = 120_000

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

const COMMIT_FETCH_LIMIT = 100

const COMMIT_ATTEMPT_CEILING = 1000

const SUPPRESSED_REQUESTS_MAX = 1024

const CONFIDENCE_RANK: Record<StrandConfidence, number> = {
  claimed: 0,
  observed: 1,
  authenticated: 2,
}

type RendezvousOutcome =
  | { kind: 'reply'; sealed: Uint8Array }
  | { kind: 'timeout'; atDeadline: boolean }
  | { kind: 'disposed' }
  | { kind: 'publish-failed'; error: unknown }

type PendingAnchorRotation = NonNullable<AnchorSlot['pending']>

function admissionsOf(entries: Array<RosterEntry>): Array<string> {
  return entries.flatMap((entry) => (entry.admission == null ? [] : [entry.admission]))
}

type ResolveAnchorRotationParams = {
  port: GroupMLS
  knownUnlanded?: boolean
  initial?: boolean
  landed?: boolean
}

type AdvanceIdentity = {
  epochAfter: number
  forced: boolean
  advance: string
  recovery?: boolean
}

type AdvanceHandleParams<TResult> = {
  port: GroupMLS
  ratchet: () => Promise<TResult>
  identity: AdvanceIdentity
  floorPosition?: LogPosition
}

type RecoveryVerdictBinding = Pick<
  RecoveryVerdict,
  'groupID' | 'requestID' | 'position' | 'commitDigest'
>

function verdictForOutcome(
  binding: RecoveryVerdictBinding,
  outcome: RecoveryCommitOutcome,
): RecoveryVerdict {
  switch (outcome.kind) {
    case 'applied':
      return {
        ...binding,
        verdict: 'confirmed',
        epoch: outcome.epoch,
        tag: confirmationTag(outcome.key, binding.requestID),
      }
    case 'superseded':
      return { ...binding, verdict: 'superseded' }
    case 'refused':
      return { ...binding, verdict: 'refused', reason: outcome.reason }
  }
}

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
    journal: hostJournal,
    recoveryJournal,
    adoptJournalled,
    anchorStore,
    appCursorStore,
    protocols,
    handlers,
    suppress,
  } = params
  const abort = new AbortController()
  const state = createPeerState({ epoch: crypto.epoch() })
  const lastRecoveryConfirmation = (): ConfirmationOutcome | undefined => state.recoveryConfirmation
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
  let revokeHolds = 0
  let heldJournalID: string | undefined
  const logSubmissions = new Set<Promise<unknown>>()
  const journal: CommitJournal | undefined =
    hostJournal == null
      ? undefined
      : {
          get: async () => {
            const entry = await hostJournal.get()
            heldJournalID = entry?.holdsLogSends === true ? entry.publishID : undefined
            return entry
          },
          put: async (entry) => {
            await hostJournal.put(entry)
            heldJournalID = entry.holdsLogSends === true ? entry.publishID : undefined
          },
          markAccepted: ({ publishID, sequenceID }) =>
            hostJournal.markAccepted({ publishID, sequenceID }),
          clear: async (publishID) => {
            await hostJournal.clear(publishID)
            if (heldJournalID === publishID) heldJournalID = undefined
            state.logDelivery?.trigger()
          },
        }
  const logSendsHeld = (): boolean => revokeHolds > 0 || heldJournalID != null
  const settleLogSubmissions = async (): Promise<void> => {
    await Promise.allSettled([...logSubmissions])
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

  let appNoticeInSerial = false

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
            hostOutbox.push(() => {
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
            if (appNoticeInSerial) hostOutbox.push(notify)
            else queueMicrotask(notify)
          },
        }
      : {}),
    scheduleDelivery: (start) => {
      hostOutbox.push(start)
    },
  })

  const finishSealBarrier = (): void => {
    state.sealBarrier = undefined
    state.releaseSealBarrier?.()
    state.releaseSealBarrier = undefined
  }

  const captureAnchor = async (advance?: string): Promise<void> => {
    const { secret, epoch } = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    if (state.disposed) return
    if (state.hubIdentity == null)
      for (const name of Object.keys(protocols)) {
        mux.retainTopic(protocolTopic({ secret, epoch, protocol: name }), {
          retention: appLogRetentionSeconds,
        })
      }
    if (state.hubIdentity == null)
      mux.retainTopic(inboxTopic({ secret, epoch, memberDID: localDID }), {
        retention: appLogRetentionSeconds,
      })
    state.anchor = { secret, epoch }
    if (advance != null) state.capturedAdvance = advance
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured }) })
    appLane.reset()
  }

  const keepAnchor = async (): Promise<void> => {
    state.anchorPending = undefined
    state.sealError = undefined
    finishSealBarrier()
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured }) })
  }
  const requireAnchorRecovery = (): void => {
    state.anchorRecoveryPending = true
    state.healRequested = true
    state.sealError = new Error('app anchor requires confirmed recovery')
  }

  const resolveAnchorRotation = async (params: ResolveAnchorRotationParams): Promise<void> => {
    const { port, knownUnlanded = false, initial = false, landed = false } = params
    const record = state.anchorPending
    if (record == null) return
    const epoch = await port.readEpoch()
    assertLive()
    const sameNumber = record.epochAfter === record.epochBefore
    const landedHere = sameNumber && landed && record.advance !== state.capturedAdvance
    if (epoch === record.epochBefore && !landedHere) {
      if (!knownUnlanded && !initial) return
      if (sameNumber && !knownUnlanded) {
        requireAnchorRecovery()
        return
      }
      await keepAnchor()
      return
    }
    if (epoch !== record.epochAfter) {
      requireAnchorRecovery()
      return
    }
    const entries = await port.rosterEntries()
    const roster = entries.map((entry) => normalizeDID(entry.did))
    const admitted =
      record.admissionsBefore != null &&
      detectLeafAdmission({ before: record.admissionsBefore, after: admissionsOf(entries) })
    if (
      record.forced ||
      admitted ||
      detectRosterChange({ before: record.rosterBefore, after: roster })
    ) {
      await captureAnchor(record.advance)
    } else {
      await keepAnchor()
    }
  }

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
          await runSerial(async () => {
            if (await replayJournal()) await rebuildEpoch()
            if (!(await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
              throw new Error('app pull is waiting for the ledger')
            }
            await reconcileCommits()
          })
          await healIfRequested()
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
  let ledgerRetryTimer: ReturnType<typeof setTimeout> | undefined
  const armLedgerRetry = (): void => {
    if (state.disposed || ledgerRetryTimer != null) return
    ledgerRetryTimer = setTimeout(() => {
      ledgerRetryTimer = undefined
      if (state.disposed) return
      let ledgerReady = false
      void ready
        .then(() => {
          if (state.disposed) return
          return runSerial(async () => {
            if (state.disposed) return
            const replayed = await replayJournal()
            if (mls != null && (await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
              ledgerReady = true
              await finalizeBootstrap(mls)
            }
            if (state.disposed) return
            const pulled = await pullCommits()
            if (!state.disposed && (replayed || pulled)) await rebuildEpoch()
          })
        })
        .catch(() => {})
        .then(() => (ledgerReady ? healIfRequested() : undefined))
    }, state.ledgerRetryBackoff)
    state.ledgerRetryBackoff = Math.min(state.ledgerRetryBackoff * 2, 60_000)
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
              if (heldJournalID != null) {
                await runSerial(async () => {
                  if (await replayJournal()) await rebuildEpoch()
                })
              }
            },
            floor: () => state.floor,
            held: () =>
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
              await runSerial(async () => {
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
              if (logSendsHeld()) return null
              const { promise: completion, resolve: settle } = defer<void>()
              logSubmissions.add(completion)
              const finish = (): void => {
                logSubmissions.delete(completion)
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

  const recoveryDiscards = new Set<() => void>()
  const registerRecoveryDiscard = (cleanup: () => void): (() => void) => {
    let discarded = false
    const discard = () => {
      if (discarded) return
      discarded = true
      recoveryDiscards.delete(discard)
      notifyHost(() => boundary.cleanup(cleanup), undefined)
    }
    recoveryDiscards.add(discard)
    return discard
  }
  const pendingCommitDiscards = new Set<() => void>()
  let disposePromise: Promise<void> | undefined
  const assertLive = (): void => {
    if (state.disposed) throw new PeerDisposedError('Peer is disposed')
  }

  let durableCursor: CommitCursor | null = null
  let cursorQualification: 'unqualified' | 'pending-rejection-write' | 'qualified' = 'unqualified'
  const qualifyCommitCursor = async (): Promise<void> => {
    if (mls == null || params.appOutbox == null) {
      cursorQualification = 'qualified'
      return
    }
    if (cursorQualification === 'unqualified') {
      const cursor = await params.appOutbox.getCommitCursor()
      const epoch = await mls.readEpoch()
      if (
        cursor != null &&
        (cursor.source !== logSource ||
          cursor.authority != null ||
          cursor.stranded === true ||
          cursor.epoch !== epoch)
      ) {
        durableCursor = { ...cursor, stranded: true }
        state.stranded = true
        state.healRequested = true
        cursorQualification = cursor.stranded === true ? 'qualified' : 'pending-rejection-write'
      } else {
        durableCursor = cursor
        if (cursor?.position != null) {
          state.reconciledHead = asLogPosition(cursor.position)
          state.floor = { epoch: cursor.epoch, position: state.reconciledHead, covered: true }
        }
        cursorQualification = 'qualified'
      }
    }
    if (cursorQualification === 'pending-rejection-write' && durableCursor != null) {
      await params.appOutbox.putCommitCursor(durableCursor)
      cursorQualification = 'qualified'
    }
  }
  const persistStrand = async (position?: LogPosition): Promise<void> => {
    if (mls == null || params.appOutbox == null) return
    await qualifyCommitCursor()
    const epoch = await mls.readEpoch()
    if (
      durableCursor != null &&
      (durableCursor.source !== logSource ||
        durableCursor.authority != null ||
        durableCursor.epoch !== epoch)
    )
      return
    if (
      durableCursor?.stranded === true &&
      durableCursor.epoch === epoch &&
      (position == null || durableCursor.position === position)
    )
      return
    const cursor: CommitCursor = {
      source: logSource,
      position: position ?? (durableCursor?.epoch === epoch ? durableCursor.position : null),
      epoch,
      stranded: true,
    }
    durableCursor = cursor
    cursorQualification = 'pending-rejection-write'
    await params.appOutbox.putCommitCursor(cursor)
    cursorQualification = 'qualified'
  }
  const pruneAbandoned = async (): Promise<void> => {
    const position = durableCursor?.position
    if (
      mls == null ||
      position == null ||
      durableCursor?.stranded === true ||
      cursorQualification !== 'qualified' ||
      durableCursor?.source !== logSource ||
      durableCursor.authority != null ||
      durableCursor.epoch !== (await mls.readEpoch()) ||
      ![...abandoned.keys()].some((abandonedPosition) => abandonedPosition < position)
    )
      return
    try {
      await recoveryJournal.forgetAbandonedBefore({ position })
      for (const abandonedPosition of abandoned.keys()) {
        if (abandonedPosition < position) abandoned.delete(abandonedPosition)
      }
    } catch {}
  }
  const saveCommitCursor = async (position: LogPosition, advanceStrand = false): Promise<void> => {
    if (mls == null) return
    await qualifyCommitCursor()
    if (state.stranded) await persistStrand(advanceStrand ? position : undefined)
    else if (params.appOutbox != null) {
      const cursor: CommitCursor = {
        source: logSource,
        position,
        epoch: await mls.readEpoch(),
      }
      await params.appOutbox.putCommitCursor(cursor)
      durableCursor = cursor
      cursorQualification = 'qualified'
    }
    await pruneAbandoned()
    state.reconciledHead = position
  }

  const appliedByEpoch = new Map<number, AppliedCommit & { confirmationEpoch?: number }>()

  let refusalHeld = false
  let freshSpent = false
  let expiredRecoveryPublication: string | null = null
  const abandoned = new Map<string, Uint8Array>()
  let recoveryRetryTimer: ReturnType<typeof setTimeout> | undefined
  const recoveryBlock = () => state.recordBlock ?? state.consistencyBlock ?? state.intentBlock
  const reportedBlocks = new Map<string, string | null>()
  const reportBlock = (
    error: RecoveryConsistencyError | RecoveryRecordError,
    source: 'record' | 'intent' | 'consistency',
    ownFailure = false,
  ): void => {
    if (reportedBlocks.has(source) && reportedBlocks.get(source) === error.publishID) return
    if (state.commitTopicID == null || (state.activeRecovery != null && !ownFailure)) return
    reportedBlocks.set(source, error.publishID)
    if (ownFailure) return
    emitRecovery({
      groupID: state.commitTopicID,
      attemptID: newPublishID(),
      trigger: 'automatic',
      phase: 'failed',
      reason: 'error',
      error,
    })
  }
  const blockRecovery = (
    error: RecoveryConsistencyError | RecoveryRecordError,
    source: 'record' | 'intent' = 'record',
  ): void => {
    if (state.retryRecoveryAdoption != null || state.recoveryFlow?.isAdopting()) return
    if (source !== 'intent') state.unresolvedRecoveryPublication = true
    if (error instanceof RecoveryConsistencyError) state.consistencyBlock = error
    else if (source === 'intent') state.intentBlock = error
    else state.recordBlock = error
    state.pendingRecovery?.discard()
    state.recoveryFlow?.discard()
    if (state.activeRecovery != null) state.healRequested = true
    state.pendingRecovery = null
    state.openRecoveryRecord = null
    if (recoveryRetryTimer != null) state.healRequested = true
    clearRecoveryRetry()
    reportBlock(error, error instanceof RecoveryConsistencyError ? 'consistency' : source)
  }
  let recoveryBackoff = 1000
  const clearRecoveryRetry = (): void => {
    if (recoveryRetryTimer != null) clearTimeout(recoveryRetryTimer)
    recoveryRetryTimer = undefined
  }
  const retryRecovery = (): void => {
    if (state.disposed || renewalHeld() || refusalHeld) return
    if (recoveryBlock() != null) {
      state.healRequested = true
      return
    }
    if (recoveryRetryTimer != null) return
    recoveryRetryTimer = setTimeout(() => {
      recoveryRetryTimer = undefined
      if (state.disposed || renewalHeld() || refusalHeld || state.activeRecovery != null) return
      state.healRequested = true
      void healIfRequested()
    }, recoveryBackoff)
    recoveryBackoff = Math.min(recoveryBackoff * 2, 60_000)
  }
  let episode: { strongest: StrandConfidence } | null = null

  const isStranded = () => state.walker?.isStranded() ?? state.stranded
  let renewalRequiredEpoch: number | null = null
  const renewalHeld = (): boolean => {
    if (renewalRequiredEpoch != null && crypto.epoch() !== renewalRequiredEpoch)
      renewalRequiredEpoch = null
    return renewalRequiredEpoch != null
  }

  const handedOwed = new Set<string>()
  let owedIntent: OwedEntriesIntent | null = null
  let intentUncertain = false
  let intentChain: Promise<void> = Promise.resolve()

  const mirrorIntent = (intent: OwedEntriesIntent | null): void => {
    owedIntent = intent
    state.awaitingBootstrap = intent?.awaitingBootstrap ?? null
    state.inFlightEntries = intent?.inFlight ?? state.awaitingBootstrap?.entries ?? null
  }

  const loadIntent = async (): Promise<void> => {
    if (mls == null) return
    try {
      const bytes = await recoveryJournal.getIntent()
      const intent = bytes == null ? null : decodeOwedIntent(bytes)
      mirrorIntent(intent)
      intentUncertain = false
      state.intentBlock = null
      reportedBlocks.delete('intent')
    } catch (error) {
      if (!(error instanceof RecoveryRecordError)) throw error
      blockRecovery(error, 'intent')
    }
  }

  const updateIntent = (
    recoveryJournal: RecoveryJournal,
    next: (current: OwedEntriesIntent | null) => OwedEntriesIntent | null,
  ): Promise<void> => {
    const update = intentChain.then(async () => {
      if (intentUncertain) await loadIntent()
      if (state.intentBlock != null) throw state.intentBlock
      const intent = next(owedIntent)
      if (intent === owedIntent) return
      if (intent == null) {
        if (owedIntent != null) await recoveryJournal.clearIntent()
      } else await recoveryJournal.putIntent(encodeOwedIntent(intent))
      mirrorIntent(intent)
    })
    intentChain = update.catch(() => {
      intentUncertain = true
    })
    return update
  }

  const settleHeldEntries = async ({
    port,
    bootstrapEntries,
  }: {
    port: GroupMLS
    bootstrapEntries?: Array<string>
  }): Promise<void> => {
    if (recoveryJournal == null) return
    if (bootstrapEntries == null && !intentUncertain && !owedIntent?.owed.length) return
    const held = new Set(await port.getLedger())
    assertLive()
    await updateIntent(recoveryJournal, (current) => {
      const settled =
        bootstrapEntries == null ? current : settleOwedIntent({ current, owed: bootstrapEntries })
      if (settled == null) return null
      const owed = settled.owed.filter((token) => !held.has(token))
      if (owed.length === 0 && settled.awaitingBootstrap == null && settled.inFlight == null)
        return null
      return owed.length === settled.owed.length ? settled : { ...settled, owed }
    })
  }

  const drainOwed = async (): Promise<Array<string>> => {
    if (mls == null || state.intentBlock != null) return []
    try {
      return await intentChain.then(async () => {
        if (intentUncertain) await loadIntent()
        if (state.intentBlock != null) return []
        const reenact = [...new Set(owedIntent?.owed ?? [])].filter(
          (token) => !handedOwed.has(token),
        )
        for (const token of reenact) handedOwed.add(token)
        return reenact
      })
    } catch {
      return []
    }
  }

  let hostOutbox: Array<() => void> = []
  let recoveryNotices: Array<() => void> = []
  const emitStrand = (observation: StrandObservation): void => {
    hostOutbox.push(() => notifyHost((value) => params.onStrand?.(value), observation))
  }
  const emitRecovery = (event: RecoveryEvent): void => {
    recoveryNotices.push(() => notifyHost((value) => params.onRecovery?.(value), event))
  }
  const observeStrand = (observation: Omit<StrandObservation, 'groupID'>): void => {
    state.bootstrapHealRequested = false
    if (state.commitTopicID == null) return
    if (
      episode != null &&
      CONFIDENCE_RANK[observation.confidence] <= CONFIDENCE_RANK[episode.strongest]
    )
      return
    episode = { strongest: observation.confidence }
    emitStrand({ ...observation, groupID: state.commitTopicID })
  }
  const closeEpisode = (): void => {
    episode = null
  }
  const flushHostOutbox = (): void => {
    const batch = hostOutbox
    hostOutbox = []
    for (const notice of batch) notice()
    if (state.activeRecovery == null) {
      const recoveries = recoveryNotices
      recoveryNotices = []
      for (const notice of recoveries) notice()
    }
  }

  let commitTail: Promise<void> = Promise.resolve()
  const runSerial = <T>(fn: () => Promise<T>): Promise<T> => {
    let wasBlocked = false
    const op = commitTail.then(async () => {
      wasBlocked = recoveryBlock() != null
      state.journalReplayed = false
      appNoticeInSerial = true
      try {
        if (state.retryRecoveryAdoption != null) await state.retryRecoveryAdoption()
        return await fn()
      } finally {
        appNoticeInSerial = false
      }
    })
    commitTail = op.then(
      () => {},
      () => {},
    )
    return op.then(
      (value) => {
        flushHostOutbox()
        if (wasBlocked && recoveryBlock() == null) queueMicrotask(() => void healIfRequested())
        state.logDelivery?.trigger()
        return value
      },
      (error: unknown) => {
        flushHostOutbox()
        if (wasBlocked && recoveryBlock() == null) queueMicrotask(() => void healIfRequested())
        state.logDelivery?.trigger()
        throw error
      },
    )
  }

  const recoveryWaiters = new Map<string, (outcome: RendezvousOutcome) => void>()
  const recoveryTimers = new Map<string, ReturnType<typeof setTimeout>>()
  const pendingReplies = new Map<string, ReturnType<typeof setTimeout>>()
  const inFlightBootstraps = new Set<Promise<void>>()
  const suppressedRequests = new Set<string>()
  const confirmationWaiters = new Map<string, ConfirmationWaiter>()
  const commitOutcomes = createRecoveryCache<RecoveryCommitOutcome>((outcome) => {
    if (outcome.kind === 'applied') outcome.key.fill(0)
  }, monotonicNow)
  const recordCommitOutcome = (position: string, outcome: RecoveryCommitOutcome): void => {
    if (commitOutcomes.get(position) != null) {
      if (outcome.kind === 'applied') outcome.key.fill(0)
      return
    }
    commitOutcomes.set({
      key: position,
      value: outcome,
      expiresAt: monotonicNow() + recoveryDeadlineMs,
    })
  }
  const verdictCache = createRecoveryCache<Promise<Uint8Array>>(undefined, monotonicNow)
  const verdictTimers = new Set<ReturnType<typeof setTimeout>>()
  const ledgerWaiters = new Map<string, (sealed: Uint8Array) => void>()
  const ledgerGatherFinishes = new Set<() => void>()
  const pendingLedgerReplies = new Set<ReturnType<typeof setTimeout>>()

  const handleRecoveryConfirmRequest = (request: RecoveryConfirmRequest): void => {
    if (mls == null || state.rendezvousTopicID == null || state.disposed) return
    const port = mls
    const topicID = state.rendezvousTopicID
    void (async () => {
      const verified = await port.verifyRecoveryRequest(request.request)
      if (
        state.disposed ||
        verified == null ||
        verified.requestID !== request.requestID ||
        normalizeDID(verified.requesterDID) === localDID
      )
        return
      const blocked = () =>
        state.pendingRecovery?.record.position != null &&
        request.position >= state.pendingRecovery.record.position
      if (blocked()) return
      let record = commitOutcomes.get(request.position)
      if (record == null) {
        await ready
        if (state.disposed) return
        await runSerial(async () => {
          if (state.disposed) return
          if (await replayJournal()) await rebuildEpoch()
          await reconcileCommits()
          if (
            state.disposed ||
            blocked() ||
            isStranded() ||
            commitOutcomes.get(request.position) != null
          )
            return
          const currentEpoch = await port.readEpoch()
          const applied = appliedByEpoch.get(currentEpoch - 1)
          if (
            applied?.confirmationEpoch !== currentEpoch ||
            applied.sequenceID !== request.position ||
            applied.digest !== request.commitDigest
          )
            return
          const derived = await port.confirmationKey({
            position: request.position,
            commitDigest: request.commitDigest,
          })
          if (state.disposed || isStranded() || derived.epoch !== applied.confirmationEpoch) {
            derived.key.fill(0)
            return
          }
          recordCommitOutcome(request.position, {
            kind: 'applied',
            commitDigest: request.commitDigest,
            ...derived,
          })
        })
        if (state.disposed || blocked()) return
        record = commitOutcomes.get(request.position)
      }
      if (record == null || record.value.commitDigest !== request.commitDigest) return
      const cacheKey = JSON.stringify([
        verified.requesterDID,
        request.requestID,
        Array.from(request.request),
        request.position,
        request.commitDigest,
      ])
      let cached = verdictCache.get(cacheKey)
      if (cached == null) {
        const verdict = verdictForOutcome(
          {
            groupID: verified.groupID,
            requestID: request.requestID,
            position: request.position,
            commitDigest: request.commitDigest,
          },
          record.value,
        )
        const sealed = port
          .sealRecoveryVerdict({ request: request.request, verdict })
          .catch((error: unknown) => {
            if (verdictCache.get(cacheKey)?.value === sealed) verdictCache.delete(cacheKey)
            throw error
          })
        verdictCache.set({ key: cacheKey, value: sealed, expiresAt: record.expiresAt })
        cached = { value: sealed, expiresAt: record.expiresAt }
      }
      const sealed = await cached.value
      const expiresAt = cached.expiresAt
      if (state.disposed || blocked() || expiresAt <= monotonicNow()) return
      const timer = setTimeout(
        () => {
          verdictTimers.delete(timer)
          if (state.disposed || blocked() || expiresAt <= monotonicNow()) return
          void mux
            .publish({
              topicID,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryVerdict,
                payload: encodeRecoveryVerdict({ requestID: request.requestID, sealed }),
              }),
            })
            .catch(() => {})
        },
        Math.max(0, Math.min(getReplyDelayMs(), recoveryTimeoutMs, expiresAt - monotonicNow())),
      )
      verdictTimers.add(timer)
    })().catch(() => {})
  }

  const handleRecoveryRequest = (request: { requestID: string; request: Uint8Array }): void => {
    const { requestID } = request
    if (mls == null || state.rendezvousTopicID == null || state.pendingRecovery != null) return
    if (suppressedRequests.has(requestID) || pendingReplies.has(requestID)) return
    const port = mls
    const topicID = state.rendezvousTopicID
    const timer = setTimeout(() => {
      pendingReplies.delete(requestID)
      void (async () => {
        try {
          if (state.pendingRecovery != null) return
          const groupInfo = await port.sealGroupInfo(request.request)
          if (state.disposed || state.pendingRecovery != null) return
          await mux.publish({
            topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.recoveryReply,
              payload: encodeRecoveryReply({ requestID, groupInfo }),
            }),
          })
        } catch {}
      })()
    }, getReplyDelayMs())
    pendingReplies.set(requestID, timer)
  }

  const handleRecoveryReply = (reply: { requestID: string; groupInfo: Uint8Array }): void => {
    suppressedRequests.add(reply.requestID)
    while (suppressedRequests.size > SUPPRESSED_REQUESTS_MAX) {
      const oldest = suppressedRequests.values().next().value
      if (oldest === undefined) break
      suppressedRequests.delete(oldest)
    }
    const replyTimer = pendingReplies.get(reply.requestID)
    if (replyTimer != null) {
      clearTimeout(replyTimer)
      pendingReplies.delete(reply.requestID)
    }
    const waiter = recoveryWaiters.get(reply.requestID)
    if (waiter != null) {
      recoveryWaiters.delete(reply.requestID)
      const timer = recoveryTimers.get(reply.requestID)
      if (timer != null) {
        clearTimeout(timer)
        recoveryTimers.delete(reply.requestID)
      }
      waiter({ kind: 'reply', sealed: reply.groupInfo })
    }
  }

  const handleLedgerRequest = (request: { requestID: string; request: Uint8Array }): void => {
    if (mls == null || state.rendezvousTopicID == null) return
    const port = mls
    const topicID = state.rendezvousTopicID
    const timer = setTimeout(() => {
      pendingLedgerReplies.delete(timer)
      void (async () => {
        try {
          if (!(await port.isLedgerComplete())) return
          const sealed = await port.sealLedger(request.request)
          if (state.disposed) return
          await mux.publish({
            topicID,
            payload: encodeHandshakeFrame({
              kind: HANDSHAKE_KIND.ledgerReply,
              payload: encodeLedgerReply({ requestID: request.requestID, sealed }),
            }),
          })
        } catch {}
      })()
    }, getReplyDelayMs())
    pendingLedgerReplies.add(timer)
  }

  const handleLedgerReply = (reply: { requestID: string; sealed: Uint8Array }): void => {
    ledgerWaiters.get(reply.requestID)?.(reply.sealed)
  }

  const advanceHandle = async <TResult>(params: AdvanceHandleParams<TResult>): Promise<TResult> => {
    const { port, ratchet, identity, floorPosition } = params
    if (state.hubIdentity == null) await qualifyCommitCursor()
    assertLive()
    await resolveAnchorRotation({ port })
    assertLive()
    const pending = state.anchorPending
    const retry = pending?.advance === identity.advance
    const confirmedRecovery = identity.recovery === true && state.anchorRecoveryPending
    if (
      (state.anchorRecoveryPending && !confirmedRecovery) ||
      (state.anchorPending != null && !retry && !confirmedRecovery)
    ) {
      throw new RecoveryRequiredError('an earlier anchor rotation is unresolved')
    }
    if (!confirmedRecovery) {
      let readable = true
      if (identity.recovery === true && state.hubIdentity != null && state.proofs != null) {
        try {
          await state.proofs.epochProof()
        } catch (error) {
          if (!(error instanceof InstalledProofUnavailableError)) throw error
          readable = false
        }
      }
      if (readable) await appLane.deliver()
    }
    assertLive()
    const entriesBefore = retry && pending != null ? [] : await port.rosterEntries()
    const rosterBefore =
      retry && pending != null
        ? pending.rosterBefore
        : entriesBefore.map((entry) => normalizeDID(entry.did))
    const epochBefore = await port.readEpoch()
    assertLive()
    const record: PendingAnchorRotation =
      retry && pending != null
        ? pending
        : {
            epochBefore,
            epochAfter: identity.epochAfter,
            rosterBefore,
            admissionsBefore: admissionsOf(entriesBefore),
            forced: identity.forced,
            advance: identity.advance,
          }
    const captured = state.anchor
    await slots?.mutate({ kind: 'anchor', update: () => ({ anchor: captured, pending: record }) })
    assertLive()
    state.anchorPending = record
    if (state.sealBarrier == null)
      state.sealBarrier = new Promise<void>((resolve) => {
        state.releaseSealBarrier = resolve
      })
    const observe = async (): Promise<void> => {
      const epoch = await port.readEpoch()
      const roster = (await port.rosterEntries()).map((entry) => normalizeDID(entry.did))
      if (rosterBefore.includes(localDID) && !roster.includes(localDID)) {
        state.locallyRemoved = true
        state.logDelivery?.removed()
      }
      if (epoch === identity.epochAfter && epoch !== record.epochBefore && floorPosition != null)
        state.floor = { epoch, position: floorPosition, covered: true }
    }
    try {
      const advanced = await ratchet()
      state.handleGeneration = {}
      if (state.hubIdentity == null && floorPosition != null) await saveCommitCursor(floorPosition)
      await observe()
      await resolveAnchorRotation({ port, knownUnlanded: true, landed: true })
      if (confirmedRecovery && state.anchorPending == null) state.anchorRecoveryPending = false
      await settleHeldEntries({ port })
      return advanced
    } catch (error) {
      try {
        await observe()
        await resolveAnchorRotation({ port })
      } catch {}
      if (state.anchorPending != null) {
        state.sealError = new Error('app anchor unavailable after failed epoch advance', {
          cause: error,
        })
      }
      throw error
    } finally {
      if (state.anchorPending == null && !state.anchorRecoveryPending) finishSealBarrier()
    }
  }

  const walkCommits = async (port: GroupMLS, topicID: string): Promise<boolean> => {
    if (state.anchorRecoveryPending) return false
    let advancedEpoch = false
    const started = state.logDelivery?.beginWalk() ?? 0
    let covered = true
    const takeHead = (head: string | null): void => {
      state.commitLogHead = head == null ? null : asLogPosition(head)
      if (covered && !state.stranded && state.floor.covered) {
        if (!advancedEpoch) state.floor = { ...state.floor, position: state.reconciledHead }
        state.logDelivery?.certify(state.floor.epoch, started)
      }
    }
    while (true) {
      if (state.disposed) return false
      const pageAfter = state.reconciledHead
      const result = checkedFetchResult(
        await mux.fetchTopic({
          topicID,
          ...(state.reconciledHead != null ? { after: state.reconciledHead } : {}),
          limit: COMMIT_FETCH_LIMIT,
        }),
      )
      if (state.disposed) return false
      const gap =
        result.gap ||
        (result.messages.length === 0 &&
          result.head != null &&
          pageAfter != null &&
          result.head > pageAfter)
      if (pageAfter == null && result.gap) {
        covered = false
        state.floor = { ...state.floor, covered: false }
      } else if (pageAfter != null && gap) {
        state.floor = { ...state.floor, covered: false }
        state.stranded = true
        state.healRequested = true
        await persistStrand()
        observeStrand({
          position: pageAfter,
          commitDigest: null,
          localEpoch: await port.readEpoch(),
          claimedEpoch: null,
          kind: 'retention-gap',
          confidence: 'claimed',
        })
        return advancedEpoch
      }
      if (result.messages.length === COMMIT_FETCH_LIMIT) {
        assertForwardPage(pageAfter, result.messages)
      }
      if (result.messages.length === 0) {
        takeHead(result.head)
        return advancedEpoch
      }
      for (const message of result.messages) {
        const position = asLogPosition(message.sequenceID)
        let frame: DecodedHandshakeFrame
        try {
          frame = decodeHandshakeFrame(message.payload)
        } catch {
          await saveCommitCursor(position)
          continue
        }
        if (frame.version !== HANDSHAKE_VERSION) {
          const localEpoch = await port.readEpoch()
          if (state.disposed) return false
          const unreadable = classifyCommit({
            header: UNKNOWN_FRAME_VERSION,
            sequenceID: position,
            commitDigest: null,
            state: { localDID, epoch: localEpoch, appliedByEpoch },
          })
          if (unreadable.row === 'ahead') state.stranded = true
          await saveCommitCursor(position)
          if (unreadable.row === 'ahead') {
            state.healRequested = true
            observeStrand({
              position,
              commitDigest: null,
              localEpoch,
              claimedEpoch: null,
              kind: 'unknown-version',
              confidence: 'claimed',
            })
          }
          continue
        }
        if (frame.kind !== HANDSHAKE_KIND.commit) {
          await saveCommitCursor(position)
          continue
        }
        let commitFrame: CommitFrame
        try {
          commitFrame = decodeCommitFrame(frame.payload)
        } catch (error) {
          if (isUnsupportedCommitFrameVersion(error)) {
            const localEpoch = await port.readEpoch()
            if (state.disposed) return false
            const unreadable = classifyCommit({
              header: UNKNOWN_FRAME_VERSION,
              sequenceID: position,
              commitDigest: null,
              state: { localDID, epoch: localEpoch, appliedByEpoch },
            })
            if (unreadable.row === 'ahead') state.stranded = true
            await saveCommitCursor(position)
            if (unreadable.row === 'ahead') {
              state.healRequested = true
              observeStrand({
                position,
                commitDigest: null,
                localEpoch,
                claimedEpoch: null,
                kind: 'unknown-version',
                confidence: 'claimed',
              })
            }
            continue
          }
          await saveCommitCursor(position)
          continue
        }

        const commitDigest = digestAppliedCommit(commitFrame.commit)
        const resolvers = createCommitEntryResolvers({
          sealedEntries: commitFrame.sealedEntries,
          openEntries: crypto.openEntries,
        })
        const openRecord = state.pendingRecovery?.record ?? state.openRecoveryRecord
        if (
          openRecord != null &&
          !openRecord.abandoned &&
          toB64U(openRecord.identity) === commitDigest &&
          (openRecord.attempt.expectedHead == null || position > openRecord.attempt.expectedHead)
        )
          return advancedEpoch
        let localEpoch = await port.readEpoch()
        if (state.disposed) return false
        while (true) {
          const readHeader = await port.readCommitHeader(commitFrame.commit)
          if (state.disposed) return false
          const header =
            readHeader?.committerDID != null
              ? { ...readHeader, committerDID: normalizeDID(readHeader.committerDID) }
              : readHeader
          const disposition = classifyCommit({
            header,
            sequenceID: position,
            commitDigest,
            state: { localDID, epoch: localEpoch, appliedByEpoch },
          })

          const abandonedIdentity = abandoned.get(position)
          const abandonedOwnCommit =
            abandonedIdentity != null && toB64U(abandonedIdentity) === commitDigest
          const committerDID = header?.committerDID ?? (abandonedOwnCommit ? localDID : undefined)
          if (
            committerDID === localDID &&
            header != null &&
            header.epoch >= localEpoch &&
            abandonedOwnCommit
          ) {
            const advanceStrand = !state.stranded
            state.stranded = true
            state.healRequested = true
            await saveCommitCursor(position, advanceStrand)
            break
          }
          if (disposition.row === 'own-unmerged') {
            state.healRequested = true
            state.stranded = true
            await persistStrand()
            observeStrand({
              position,
              commitDigest,
              localEpoch,
              claimedEpoch: header?.epoch ?? null,
              kind: 'own-unmerged',
              confidence: 'authenticated',
            })
            return advancedEpoch
          }
          if (disposition.row === 'ahead') {
            state.stranded = true
            await saveCommitCursor(position)
            state.healRequested = true
            observeStrand({
              position,
              commitDigest,
              localEpoch,
              claimedEpoch: header?.epoch ?? null,
              kind: 'ahead',
              confidence: 'claimed',
            })
            break
          }
          if (disposition.row === 'history') {
            await saveCommitCursor(position)
            break
          }
          if (disposition.row === 'fork') {
            if (header?.external && disposition.branch !== 'losing' && !state.stranded)
              recordCommitOutcome(position, { commitDigest, kind: 'superseded' })
            if (disposition.branch === 'losing') state.stranded = true
            await saveCommitCursor(position)
            if (disposition.branch === 'losing') {
              state.healRequested = true
              observeStrand({
                position,
                commitDigest,
                localEpoch,
                claimedEpoch: header?.epoch ?? null,
                kind: 'fork-losing',
                confidence: 'observed',
              })
            }
            break
          }
          if (disposition.row === 'poison') {
            await saveCommitCursor(position)
            break
          }

          if (state.disposed) return false
          const framedEpoch = localEpoch
          const anchorEpochBefore = state.anchor.epoch
          let confirmationEpoch: number | undefined
          let applied: ProcessCommitResult
          try {
            applied = await advanceHandle({
              port,
              ratchet: async () => {
                if (state.disposed) {
                  return { advanced: false, epochBefore: framedEpoch, epochAfter: framedEpoch }
                }
                const result = await port.processCommit({
                  commit: commitFrame.commit,
                  ...(message.transition != null
                    ? { transition: { ...message.transition, topicID: message.topicID } }
                    : {}),
                  context: {
                    senderDID: message.senderDID,
                    ...resolvers,
                  },
                })
                if (header?.external && result.advanced && !state.stranded) {
                  const derived = await port.confirmationKey({ position, commitDigest })
                  recordCommitOutcome(position, { kind: 'applied', commitDigest, ...derived })
                  confirmationEpoch = result.epochAfter
                }
                return result
              },
              identity: {
                epochAfter: (header?.epoch ?? framedEpoch) + 1,
                forced: header?.external === true,
                advance: commitDigest,
              },
              floorPosition: position,
            })
          } catch (error) {
            if (state.disposed) return false
            if (!isMissingLedgerEntries(error)) {
              throw error
            }
            if ((await port.readEpoch()) !== framedEpoch) {
              await resolveAnchorRotation({ port })
              throw error
            }
            await resolveAnchorRotation({ port, knownUnlanded: true })
            await saveCommitCursor(position)
            break
          }
          if (state.disposed) return false
          if (!applied.advanced && applied.epochBefore !== framedEpoch) {
            advancedEpoch = true
            localEpoch = applied.epochBefore
            continue
          }
          if (applied.advanced) {
            advancedEpoch = true
            appliedByEpoch.set(framedEpoch, {
              sequenceID: position,
              digest: commitDigest,
              ...(confirmationEpoch == null ? {} : { confirmationEpoch }),
            })
            if (header?.external) state.logDelivery?.rejoined(anchorEpochBefore)
          }
          if (header?.external && !applied.advanced && !state.stranded)
            recordCommitOutcome(position, {
              kind: 'refused',
              commitDigest,
              reason: applied.refusal ?? 'invalid',
            })
          await saveCommitCursor(position)
          break
        }
      }
      if (result.messages.at(-1)?.sequenceID === result.head) {
        takeHead(result.head)
        return advancedEpoch
      }
      assertForwardPage(pageAfter, result.messages)
    }
  }

  const pullCommits = async (): Promise<boolean> => {
    if (state.disposed) return false
    if (!state.journalReplayed) {
      throw new Error(
        'pullCommits: the journal must be replayed first in every lane operation, or a peer that crashed on its own commit heals from it instead of adopting it',
      )
    }
    if (mls == null || state.commitTopicID == null) return false
    if (!(await mls.isLedgerComplete())) {
      armLedgerRetry()
      return false
    }
    state.ledgerRetryBackoff = 1000
    const epochBefore = await mls.readEpoch()
    if (state.disposed) return false
    const anchorBefore = state.anchor
    try {
      const advanced =
        state.walker == null
          ? await walkCommits(mls, state.commitTopicID)
          : await state.walker.walk()
      if (advanced || state.walker?.isStranded())
        await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
      if (state.disposed) return false
      await appLane.deliver()
      if (state.disposed) return false
      return advanced
    } catch (error) {
      if (state.disposed) return false
      if (epochRuntime.hasInboxLane()) {
        const epochAfter = await mls.readEpoch()
        if (state.disposed) return false
        if (epochAfter !== epochBefore || state.anchor !== anchorBefore) {
          try {
            await rebuildEpoch()
          } catch {}
        }
      }
      if (state.disposed) return false
      if (crypto.pending != null && !appPullActive) {
        state.appPullNeeded = true
        armAppPull(state.appPullBackoff)
        state.appPullBackoff = Math.min(state.appPullBackoff * 2, 60_000)
      }
      throw error
    }
  }

  const reconcileCommits = async (): Promise<void> => {
    const advanced = await pullCommits()
    if (!state.disposed && advanced) await rebuildEpoch()
  }

  const onCommitDelivery = (_message: StoredMessage, ack: () => void): void => {
    ack()
    void ready
      .then(() => {
        if (state.disposed) return
        return runSerial(async () => {
          if (state.disposed) return
          const replayed = await replayJournal()
          if (mls != null && (await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
            await finalizeBootstrap(mls)
          }
          if (state.disposed) return
          const pulled = await pullCommits()
          if (!state.disposed && (replayed || pulled)) await rebuildEpoch()
        })
      })
      .catch(() => {})
      .then(() => healIfRequested())
  }

  const onRendezvousMessage = (message: StoredMessage, ack: () => void): void => {
    ack()
    if (mls == null) return
    let frame: DecodedHandshakeFrame
    try {
      frame = decodeHandshakeFrame(message.payload)
    } catch {
      return
    }
    if (frame.version !== HANDSHAKE_VERSION) return
    try {
      if (frame.kind === HANDSHAKE_KIND.recoveryRequest) {
        handleRecoveryRequest(decodeRecoveryRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryReply) {
        handleRecoveryReply(decodeRecoveryReply(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.ledgerRequest) {
        handleLedgerRequest(decodeLedgerRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.ledgerReply) {
        handleLedgerReply(decodeLedgerReply(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryConfirmRequest) {
        handleRecoveryConfirmRequest(decodeRecoveryConfirmRequest(frame.payload))
      } else if (frame.kind === HANDSHAKE_KIND.recoveryVerdict) {
        const verdict = decodeRecoveryVerdict(frame.payload)
        confirmationWaiters.get(verdict.requestID)?.receive(verdict.sealed)
      }
    } catch {}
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
      listener: onRendezvousMessage,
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
    await runSerial(async () => {
      if (state.disposed) return
      await qualifyCommitCursor()
      if (state.disposed || state.anchorRecoveryPending) return
      if (await replayJournal()) await rebuildEpoch()
      if (state.disposed) return
      const ledgerReady = await ensureLedger(monotonicNow() + recoveryTimeoutMs)
      if (state.disposed) return
      if (ledgerReady) {
        await finalizeBootstrap(mls)
        if (state.disposed) return
      }
      await pullCommits()
    }).catch(() => {})
  }

  type FrameCommitParams = {
    controllerChains?: Array<Array<SignedEvent>>
    commit: Uint8Array
    bodies: Array<string>
    tokens: Array<string>
    framedAt: number | null
  }

  const frameCommit = async ({
    commit,
    bodies,
    tokens,
    framedAt,
    controllerChains,
  }: FrameCommitParams): Promise<{ payload: Uint8Array; epoch: number }> => {
    const { sealed: sealedEntries, epoch } = await sealCommitCompanion({
      sealEntries: crypto.sealEntries,
      entries: bodies,
      tokens,
      controllerChains,
    })
    if (framedAt != null && epoch !== framedAt) {
      throw new Error(
        'commit: the local group has already advanced past the epoch this commit was framed at. A commit is adopted in onAccepted, never before.',
      )
    }
    const payload = encodeHandshakeFrame({
      kind: HANDSHAKE_KIND.commit,
      payload: encodeCommitFrame({ commit, sealedEntries }),
    })
    assertFrameFits(payload)
    return { payload, epoch }
  }

  const replayCommitJournal = async (): Promise<boolean> => {
    state.journalReplayed = true
    if (state.anchorRecoveryPending) return false
    if (mls == null || journal == null || state.commitTopicID == null) return false
    const entry = await journal.get()
    if (state.disposed || entry == null) return false
    if (entry.holdsLogSends === true) await settleLogSubmissions()
    if (state.disposed) return false
    const loseAttempt = async (): Promise<false> => {
      await journal.clear(entry.publishID)
      if (state.disposed) return false
      state.lostCommit =
        entry.kind === 'ledger'
          ? { kind: 'ledger', tokens: entry.bodies, journal: entry.journal }
          : { kind: entry.kind, journal: entry.journal }
      return false
    }
    const adoptIfLive = async (): Promise<void> => {
      if (state.disposed) return
      await adoptJournalled(entry.journal)
    }

    const handleEpoch = await mls.readEpoch()
    if (state.disposed) return false
    if (entry.acceptedAs == null && handleEpoch > entry.epoch) return loseAttempt()

    if (entry.acceptedAs != null) {
      const accepted = asLogPosition(entry.acceptedAs)
      state.reconciledHead = accepted
      state.commitLogHead = accepted
      appliedByEpoch.set(entry.epoch, {
        sequenceID: accepted,
        digest: digestAppliedCommit(entry.commit),
      })
      await resolveAnchorRotation({ port: mls })
      let alreadyInstalled = false
      if (
        state.proofs != null &&
        state.hubIdentity != null &&
        entry.transition != null &&
        state.anchorPending == null &&
        !state.anchorRecoveryPending
      ) {
        const rotation = decodeHubStatement(
          decodeSignedHubStatement(entry.transition.rotation).statement,
        )
        const installed = await state.proofs.position()
        if (state.disposed) return false
        alreadyInstalled =
          rotation.kind === 'rotation' &&
          toB64U(rotation.chainID) === state.hubIdentity.chainID &&
          rotation.commitTopic === state.commitTopicID &&
          rotation.publishID === entry.publishID &&
          rotation.expectedHead === entry.expectedHead &&
          rotation.epoch === entry.epoch + 1 &&
          installed.epoch === rotation.epoch &&
          installed.nodeID ===
            toB64U(deriveNodeID({ chainID: rotation.chainID, publicKey: rotation.childKey }))
      }
      if (state.hubIdentity == null && handleEpoch > entry.epoch) await saveCommitCursor(accepted)
      else if (alreadyInstalled) await adoptIfLive()
      else
        await advanceHandle({
          port: mls,
          ratchet: adoptIfLive,
          identity: {
            epochAfter: entry.epoch + 1,
            forced: false,
            advance: digestAppliedCommit(entry.commit),
          },
          floorPosition: accepted,
        })
      if (state.disposed) return false
      await state.anchoredCommit?.adopted()
      await journal.clear(entry.publishID)
      await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
      return true
    }

    if (handleEpoch !== entry.epoch) {
      throw new JournalEpochError(
        `commit replay: the journalled commit was framed at epoch ${entry.epoch}, and this group is now at ${handleEpoch}. A commit is adopted in onAccepted, and nowhere else.`,
      )
    }

    const { payload } = await frameCommit({
      commit: entry.commit,
      controllerChains: entry.controllerChains,
      bodies: entry.bodies,
      tokens: entry.tokens,
      framedAt: entry.epoch,
    })
    if (state.disposed) return false
    let sequenceID: string
    let refreshRounds = 0
    while (true) {
      try {
        sequenceID = (
          await mux.publish({
            topicID: state.commitTopicID,
            payload,
            retain: 'log',
            expectedHead: entry.expectedHead,
            publishID: entry.publishID,
            ...(entry.transition != null ? { transition: entry.transition } : {}),
          })
        ).sequenceID
        if (state.disposed) return false
        break
      } catch (error) {
        if (state.disposed) return false
        if (isHeadMismatch(error)) return loseAttempt()
        const refusal = await state.anchoredCommit?.replayRefusal({ entry, error })
        if (state.disposed) return false
        if (refusal === 'lost') return false
        if (refusal === 'blocked' && hubErrorCodeOf(error) == null) {
          const blocked = new HubActivationError({ phase: 'proof', cause: error })
          throw blocked
        }
        if (refusal !== 'refresh' || state.refreshCommitReplay == null) throw error
        if (refreshRounds > 0) {
          const advanced = await state.walker?.walk()
          if (state.disposed) return false
          const winner = appliedByEpoch.get(entry.epoch)
          if (advanced && winner != null && winner.digest !== digestAppliedCommit(entry.commit))
            return loseAttempt()
        }
        if (refreshRounds === 3) throw error
        refreshRounds++
        await state.refreshCommitReplay()
        if (state.disposed) return false
      }
    }
    await journal.markAccepted({ publishID: entry.publishID, sequenceID })
    if (state.disposed) return false
    const accepted = asLogPosition(sequenceID)
    state.reconciledHead = accepted
    state.commitLogHead = accepted
    appliedByEpoch.set(entry.epoch, {
      sequenceID: accepted,
      digest: digestAppliedCommit(entry.commit),
    })
    await advanceHandle({
      port: mls,
      ratchet: adoptIfLive,
      identity: {
        epochAfter: entry.epoch + 1,
        forced: false,
        advance: digestAppliedCommit(entry.commit),
      },
      floorPosition: accepted,
    })
    if (state.disposed) return false
    await state.anchoredCommit?.adopted()
    await journal.clear(entry.publishID)
    await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
    return true
  }

  const markRecoveryPublished = async (
    candidate: RecoveryCandidate,
    recoveryJournal: RecoveryJournal,
  ): Promise<void> => {
    const { record, pending } = candidate
    if (record.position == null || record.fingerprint != null) return
    const key = await pending.confirmationKey({
      position: record.position,
      commitDigest: toB64U(record.identity),
    })
    const copy = key.slice()
    try {
      const fingerprint = recoveryAdoptionFingerprint(copy)
      await recoveryJournal.markPublished({
        publishID: record.publishID,
        position: record.position,
        fingerprint,
      })
      record.fingerprint = fingerprint
    } finally {
      copy.fill(0)
      key.fill(0)
    }
  }

  const retainUnadoptedIntent = async (
    record: OpenRecoveryRecord,
    recoveryJournal: RecoveryJournal,
  ): Promise<void> => {
    if (owedIntent?.awaitingBootstrap?.publishID !== record.publishID) return
    await updateIntent(recoveryJournal, (current) => ({
      owed: current?.owed ?? [],
      inFlight: [
        ...new Set([...(current?.inFlight ?? []), ...(current?.awaitingBootstrap?.entries ?? [])]),
      ],
      awaitingBootstrap: null,
    }))
  }

  const recoveryPublish = async (record: OpenRecoveryRecord, commits: string) => {
    const { payload } = await frameCommit({
      commit: record.attempt.commit,
      bodies: [],
      tokens: [],
      framedAt: null,
    })
    assertLive()
    const delegated = record.attempt.delegated
    const publish = () =>
      mux.publish({
        topicID: commits,
        payload,
        retain: 'log',
        expectedHead: record.attempt.expectedHead,
        publishID: record.publishID,
        ...(delegated == null
          ? {}
          : {
              transition: {
                rotation: delegated.rotation,
                handover: null,
                delegation: delegated.delegation,
              },
            }),
      })
    return publish
  }

  type ReconcileRecoveryRecordParams = {
    port: GroupMLS
    commits: string
    recoveryJournal: RecoveryJournal
  }

  const reconcileRecoveryRecord = async ({
    port,
    commits,
    recoveryJournal,
  }: ReconcileRecoveryRecordParams): Promise<boolean> => {
    if (state.recoveryFlow != null) {
      let running = false
      try {
        const identities = await recoveryJournal.abandoned()
        abandoned.clear()
        for (const identity of identities) abandoned.set(identity.position, identity.identity)
        if (state.recoveryFlowRunning) return false
        if (state.intentBlock != null || intentUncertain) await loadIntent()
        const stored = await recoveryJournal.get()
        const record = stored == null ? null : openRecord(stored)
        if (
          state.consistencyBlock != null &&
          record?.publishID !== state.consistencyBlock.publishID
        ) {
          state.consistencyBlock = null
          reportedBlocks.delete('consistency')
        }
        state.recordBlock = null
        reportedBlocks.delete('record')
        state.unresolvedRecoveryPublication = record != null && !record.abandoned
        if (recoveryBlock() != null) return false
        state.recoveryFlowRunning = true
        running = true
        const advanced = await state.recoveryFlow.resume()
        if (advanced) {
          state.recoveryResumed = true
          state.unresolvedRecoveryPublication = false
          state.stranded = false
          state.healRequested = false
          state.recoveryGeneration++
          clearRecoveryRetry()
        }
        return advanced
      } catch (error) {
        if (!(error instanceof RecoveryRecordError) && !(error instanceof RecoveryConsistencyError))
          throw error
        blockRecovery(error, 'record')
        return false
      } finally {
        if (running) state.recoveryFlowRunning = false
      }
    }
    state.openRecoveryRecord = null
    if (state.intentBlock != null) await loadIntent()
    try {
      const identities = await recoveryJournal.abandoned()
      abandoned.clear()
      for (const identity of identities) {
        abandoned.set(identity.position, identity.identity)
      }
      await pruneAbandoned()
      if (state.pendingRecoveryClear != null) {
        try {
          await recoveryJournal.clear(state.pendingRecoveryClear)
          state.pendingRecoveryClear = null
        } catch {
          return false
        }
      }
      if (state.pendingRecovery != null) {
        await markRecoveryPublished(state.pendingRecovery, recoveryJournal)
        return false
      }
      const stored = await recoveryJournal.get()
      if (
        state.consistencyBlock != null &&
        stored?.publishID !== state.consistencyBlock.publishID
      ) {
        state.consistencyBlock = null
        reportedBlocks.delete('consistency')
      }
      state.unresolvedRecoveryPublication = stored != null
      const record = stored == null ? null : openRecord(stored)
      if (record == null) {
        state.recordBlock = null
        reportedBlocks.delete('record')
        return false
      }
      const anchored = (await port.hubAnchor()) != null
      if (anchored !== (record.attempt.delegated != null))
        throw new RecoveryRecordError({
          publishID: record.publishID,
          cause: new Error('Recovery anchor differs'),
        })
      state.recordBlock = null
      reportedBlocks.delete('record')
      if (recoveryBlock() != null) return false
      if (record.abandoned) {
        await retainUnadoptedIntent(record, recoveryJournal)
        state.unresolvedRecoveryPublication = false
        return false
      }
      state.openRecoveryRecord = record
      let successor: RecordSuccessor
      if (anchored) {
        if (record.position != null) successor = { kind: 'found', position: record.position }
        else {
          const chain = mux.chain
          if (chain == null) return false
          const publish = await recoveryPublish(record, commits)
          const result = await publishDelegatedAttempt({ record, chain, publish })
          if (result.kind === 'refused') {
            await retainUnadoptedIntent(record, recoveryJournal)
            await recoveryJournal.clear(record.publishID)
            state.openRecoveryRecord = null
            state.unresolvedRecoveryPublication = false
            return false
          }
          successor = { kind: 'found', position: result.position }
        }
      } else successor = await lookupRecordSuccessor({ record, commits })
      if (successor.kind === 'absent') {
        const publish = await recoveryPublish(record, commits)
        try {
          const { sequenceID } = await publish()
          successor = { kind: 'found', position: sequenceID }
        } catch (error) {
          if (!isHeadMismatch(error)) throw error
          successor = await lookupRecordSuccessor({ record, commits })
        }
      }
      assertLive()
      if (successor.kind === 'lost') {
        await retainUnadoptedIntent(record, recoveryJournal)
        await recoveryJournal.clear(record.publishID)
        state.openRecoveryRecord = null
        state.unresolvedRecoveryPublication = false
        return false
      }
      if (successor.kind !== 'found') return false
      const position = asLogPosition(successor.position)
      let adopted = false
      if (record.fingerprint != null) {
        const derived = await port.confirmationKey({
          position,
          commitDigest: toB64U(record.identity),
        })
        if (derived != null) {
          try {
            adopted =
              derived.epoch === record.attempt.epoch &&
              recoveryAdoptionFingerprint(derived.key).every(
                (byte, index) => byte === record.fingerprint?.[index],
              )
          } finally {
            derived.key.fill(0)
          }
        }
      }
      assertLive()
      if (!adopted) {
        await retainUnadoptedIntent(record, recoveryJournal)
        await recoveryJournal.markAbandoned({ publishID: record.publishID, position })
        abandoned.set(position, record.identity)
        state.openRecoveryRecord = null
        state.unresolvedRecoveryPublication = false
        return false
      }
      state.openRecoveryRecord = null
      state.unresolvedRecoveryPublication = false
      const sourceEpoch = (await port.readCommitHeader(record.attempt.commit))?.epoch
      if (sourceEpoch != null) {
        appliedByEpoch.set(sourceEpoch, { sequenceID: position, digest: toB64U(record.identity) })
      }
      state.reconciledHead = position
      state.commitLogHead = position
      await advanceHandle({
        port,
        ratchet: async () => {
          state.stranded = false
          state.healRequested = false
        },
        identity: {
          epochAfter: record.attempt.epoch,
          forced: true,
          advance: toB64U(record.identity),
          recovery: true,
        },
        floorPosition: position,
      })
      assertLive()
      await saveCommitCursor(position)
      state.pendingRecoveryClear = record.publishID
      try {
        await recoveryJournal.clear(record.publishID)
        state.pendingRecoveryClear = null
      } catch {}
      return true
    } catch (error) {
      if (!(error instanceof RecoveryRecordError) && !(error instanceof RecoveryConsistencyError))
        throw error
      blockRecovery(error, 'record')
      return false
    }
  }

  const replayJournal = async (): Promise<boolean> => {
    const replayed = await replayCommitJournal()
    if (state.disposed || mls == null || state.commitTopicID == null) return replayed
    const adopted = await reconcileRecoveryRecord({
      port: mls,
      commits: state.commitTopicID,
      recoveryJournal,
    })
    await settleHeldEntries({ port: mls })
    return replayed || adopted
  }

  const takeLost = async (): Promise<LaneResult> => {
    const lost = state.lostCommit
    state.lostCommit = undefined
    const reenact = await drainOwed()
    return {
      ...(lost != null ? { lost } : {}),
      ...(reenact.length > 0 ? { reenact } : {}),
    }
  }

  const repairRejoin = async (): Promise<void> => {
    if (state.disposed || state.awaitingBootstrap == null) return
    if (mls != null) await resolveAnchorRotation({ port: mls })
    if (state.disposed) return
    if (state.rejoinRuntimeNeedsBuild) {
      await rebuildEpoch()
      if (state.disposed) return
      state.rejoinRuntimeNeedsBuild = false
    }
  }

  const finalizeBootstrap = async (port: GroupMLS): Promise<void> => {
    assertLive()
    if (state.awaitingBootstrap == null) return
    if (
      state.awaitingBootstrap.publishID != null &&
      (state.unresolvedRecoveryPublication ||
        state.recordBlock != null ||
        state.consistencyBlock != null ||
        state.pendingRecovery?.record.publishID === state.awaitingBootstrap.publishID ||
        state.openRecoveryRecord?.publishID === state.awaitingBootstrap.publishID)
    )
      return
    const { attemptID, trigger, entries } = state.awaitingBootstrap
    await repairRejoin()
    assertLive()
    await settleHeldEntries({ port, bootstrapEntries: entries })
    if (state.bootstrapHealRequested) {
      state.healRequested = false
      state.bootstrapHealRequested = false
    }
    state.recoveryGeneration += 1
    closeEpisode()
    requestAppPull()
    if (state.commitTopicID != null) {
      emitRecovery({ phase: 'bootstrapped', groupID: state.commitTopicID, attemptID, trigger })
    }
  }

  const ensureLedger = async (deadline: number): Promise<boolean> => {
    if (mls == null || state.rendezvousTopicID == null) return true
    await repairRejoin()
    if (state.disposed) return false
    const port = mls
    const topicID = state.rendezvousTopicID
    const complete = await port.isLedgerComplete()
    if (state.disposed) return false
    if (complete) return true

    const requestID = newPublishID()
    const request = await port.createRecoveryRequest({
      purpose: 'ledger',
      requestID,
      deadlineMs: Math.max(recoveryTimeoutMs, recoveryDeadlineMs),
    })
    if (state.disposed) return false
    const bootstrapped = await new Promise<boolean>((resolve) => {
      let settled = false
      const bootstraps = new Set<Promise<void>>()
      const finish = (complete: boolean): void => {
        if (settled) return
        settled = true
        ledgerWaiters.delete(requestID)
        ledgerGatherFinishes.delete(finishOnDispose)
        clearTimeout(timer)
        if (bootstraps.size === 0) resolve(complete && !state.disposed)
        else
          void Promise.allSettled([...bootstraps]).then((results) => {
            resolve(
              !state.disposed &&
                (complete || results.some((result) => result.status === 'fulfilled')),
            )
          })
      }
      const finishOnDispose = () => finish(false)
      const timer = setTimeout(() => finish(false), Math.max(0, deadline - monotonicNow()))
      ledgerGatherFinishes.add(finishOnDispose)
      ledgerWaiters.set(requestID, (sealed) => {
        void (async () => {
          if (settled || state.disposed) return
          try {
            const tokens = await port.openSealedLedger({ sealed, requestID })
            if (tokens == null) return
            if (settled || state.disposed) return
            const bootstrap = port.bootstrapLedger(tokens)
            bootstraps.add(bootstrap)
            inFlightBootstraps.add(bootstrap)
            try {
              await bootstrap
            } finally {
              bootstraps.delete(bootstrap)
              inFlightBootstraps.delete(bootstrap)
            }
            finish(true)
          } catch {}
        })()
      })
      void mux
        .publish({
          topicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.ledgerRequest,
            payload: encodeLedgerRequest({ requestID, request }),
          }),
        })
        .catch(() => {})
    })
    if (bootstrapped) await settleHeldEntries({ port })
    return bootstrapped
  }

  const commit = async ({
    build: buildInput,
    ...options
  }: GroupPeerCommitParams): Promise<LaneResult> => {
    if (options?.holdLogSends === true) revokeHolds++
    try {
      return await commitHeld(buildInput, options)
    } finally {
      if (options?.holdLogSends === true) revokeHolds--
      state.logDelivery?.trigger()
    }
  }

  const commitHeld = async (
    buildInput: () => Promise<PendingCommit>,
    options?: { holdLogSends?: true; controllerChains?: Array<Array<SignedEvent>> },
  ): Promise<LaneResult> => {
    const build = wrapCommitBuild(boundary, buildInput)
    await ready
    assertLive()
    if (state.anchorRecoveryPending)
      throw new RecoveryRequiredError('commit: app anchor requires confirmed recovery')
    if (state.activeRecovery != null) await state.activeRecovery
    if (mls == null || journal == null || state.commitTopicID == null) {
      throw new Error('commit: this peer has no MLS port, so it has no group to commit to')
    }
    const slot = journal
    const topicID = state.commitTopicID
    const op = runSerial(async () => {
      assertLive()
      if (await replayJournal()) await rebuildEpoch()
      assertLive()
      const stored = await recoveryJournal.get()
      const recoveryRecord = stored == null || recoveryBlock() != null ? null : openRecord(stored)
      if (
        recoveryRecord != null &&
        !recoveryRecord.abandoned &&
        recoveryRecord.publishID !== state.pendingRecoveryClear
      ) {
        throw new RecoveryRequiredError('commit: a recovery publication is awaiting confirmation')
      }
      if (!(await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
        assertLive()
        throw new RecoveryRequiredError(
          'commit: the ledger is incomplete, so this handle rejoined the group and its bootstrap has not completed — its roster has reset, and a commit built now would be judged against a group whose admins it cannot see. It must finish bootstrapping its ledger before it can commit again.',
        )
      }
      await finalizeBootstrap(mls)
      assertLive()

      const deadline = monotonicNow() + commitDeadlineMs
      for (let attempt = 0; attempt < COMMIT_ATTEMPT_CEILING; attempt++) {
        if (state.walker?.isStranded())
          throw new RecoveryRequiredError('commit: the anchored commit walk requires recovery')
        await reconcileCommits()
        assertLive()

        if (isStranded() || state.anchorRecoveryPending) {
          throw new RecoveryRequiredError(
            'commit: the log holds a frame this peer cannot reconcile with — its own un-merged commit, or a commit from an epoch ahead of it. It must recover before it can commit again.',
          )
        }

        await mls.prepareCommitBuild?.()
        assertLive()
        const builtEpoch = await mls.readEpoch()
        assertLive()
        let built: PendingCommit
        try {
          built = await build()
        } catch (error) {
          if (!isHeadMismatch(error)) throw error
          assertLive()
          if (monotonicNow() >= deadline)
            throw new CommitDeadlineError('commit: build kept rebasing past its deadline', {
              cause: error,
            })
          continue
        }
        const pending = wrapPendingCommit(boundary, built)
        let markedAccepted = false
        let discarded = false
        const discard = () => {
          if (markedAccepted || discarded) return
          discarded = true
          pendingCommitDiscards.delete(discard)
          notifyHost(() => boundary.cleanup(() => built.onDiscarded()), undefined)
        }
        pendingCommitDiscards.add(discard)
        try {
          assertLive()
          await mls.commitBuildFramed?.()
          assertLive()

          const publishID = newPublishID()
          let prepared: Pick<JournalEntry, 'expectedHead' | 'transition'> | undefined
          try {
            prepared = await state.anchoredCommit?.prepare({
              pending,
              publishID,
              builtEpoch,
            })
          } catch (error) {
            if (!isHeadMismatch(error)) throw error
            assertLive()
            if (monotonicNow() >= deadline)
              throw new CommitDeadlineError('commit: build kept rebasing past its deadline', {
                cause: error,
              })
            continue
          }
          const expectedHead = prepared?.expectedHead ?? state.commitLogHead
          const { payload, epoch: framedEpoch } = await frameCommit({
            commit: pending.commit,
            controllerChains: [
              ...(options?.controllerChains ?? []),
              ...(pending.controllerChains ?? []),
            ],
            bodies: pending.bodies,
            tokens: pending.tokens,
            framedAt: crypto.frameEpoch(pending.commit),
          })
          assertLive()
          if (options?.holdLogSends === true) await settleLogSubmissions()
          assertLive()
          await slot.put({
            publishID,
            expectedHead,
            ...(prepared?.transition == null ? {} : { transition: prepared.transition }),
            epoch: framedEpoch,
            commit: pending.commit,
            controllerChains: [
              ...(options?.controllerChains ?? []),
              ...(pending.controllerChains ?? []),
            ],
            bodies: pending.bodies,
            tokens: pending.tokens,
            kind: pending.kind,
            journal: pending.journal,
            ...(options?.holdLogSends === true ? { holdsLogSends: true } : {}),
          })
          assertLive()

          let sequenceID: string
          try {
            sequenceID = (
              await mux.publish({
                topicID,
                payload,
                retain: 'log',
                expectedHead,
                publishID,
                ...(prepared?.transition == null ? {} : { transition: prepared.transition }),
              })
            ).sequenceID
            assertLive()
          } catch (error) {
            if (state.disposed) throw new PeerDisposedError('Peer is disposed', { cause: error })
            if (!isHeadMismatch(error)) {
              throw error
            }
            await slot.clear(publishID)
            assertLive()
            if (monotonicNow() >= deadline) {
              throw new CommitDeadlineError(
                `commit: still rebasing after ${commitDeadlineMs}ms and ${attempt + 1} attempts`,
                { cause: error },
              )
            }
            continue
          }

          await slot.markAccepted({ publishID, sequenceID })
          markedAccepted = true
          pendingCommitDiscards.delete(discard)
          assertLive()

          const accepted = asLogPosition(sequenceID)
          state.reconciledHead = accepted
          state.commitLogHead = accepted
          appliedByEpoch.set(framedEpoch, {
            sequenceID: accepted,
            digest: digestAppliedCommit(pending.commit),
          })
          await advanceHandle({
            port: mls,
            ratchet: () => pending.onAccepted(),
            identity: {
              epochAfter: framedEpoch + 1,
              forced: false,
              advance: digestAppliedCommit(pending.commit),
            },
            floorPosition: accepted,
          })
          assertLive()
          await state.anchoredCommit?.adopted()
          await slot.clear(publishID)
          assertLive()
          await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
          await rebuildEpoch()
          assertLive()
          return await takeLost()
        } finally {
          discard()
        }
      }
      throw new CommitDeadlineError(
        `commit: gave up after ${COMMIT_ATTEMPT_CEILING} attempts inside its deadline`,
      )
    })
    void op.catch(() => {}).then(() => healIfRequested())
    return op
  }

  const replay = async (): Promise<LaneResult> => {
    await ready
    assertLive()
    return runSerial(async () => {
      if (await replayJournal()) await rebuildEpoch()
      if (mls != null && (await ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
        await finalizeBootstrap(mls)
      }
      assertLive()
      return await takeLost()
    })
  }

  type RequestGroupInfoParams = {
    request: Uint8Array
    requestID: string
    topicID: string
    deadline: number
  }

  const requestGroupInfo = async ({
    request,
    requestID,
    topicID,
    deadline,
  }: RequestGroupInfoParams): Promise<RendezvousOutcome> => {
    const remaining = deadline - monotonicNow()
    const wait = Math.max(0, Math.min(recoveryTimeoutMs, remaining))
    const atDeadline = remaining <= recoveryTimeoutMs
    return await new Promise<RendezvousOutcome>((resolve) => {
      recoveryWaiters.set(requestID, resolve)
      recoveryTimers.set(
        requestID,
        setTimeout(() => {
          recoveryTimers.delete(requestID)
          if (recoveryWaiters.delete(requestID)) resolve({ kind: 'timeout', atDeadline })
        }, wait),
      )
      void Promise.resolve(
        mux.publish({
          topicID,
          payload: encodeHandshakeFrame({
            kind: HANDSHAKE_KIND.recoveryRequest,
            payload: encodeRecoveryRequest({ requestID, request }),
          }),
        }),
      ).catch((error: unknown) => {
        if (!recoveryWaiters.delete(requestID)) return
        const timer = recoveryTimers.get(requestID)
        if (timer != null) clearTimeout(timer)
        recoveryTimers.delete(requestID)
        resolve({ kind: 'publish-failed', error })
      })
    })
  }

  const readCommitHead = async (topicID: string): Promise<LogPosition | null> => {
    const result = checkedFetchResult(
      await mux.fetchTopic({
        topicID,
        ...(state.reconciledHead != null ? { after: state.reconciledHead } : {}),
        limit: 1,
      }),
    )
    return result.head == null ? null : asLogPosition(result.head)
  }

  type LookupRecordSuccessorParams = { record: OpenRecoveryRecord; commits: string }

  const lookupRecordSuccessor = async ({
    record,
    commits,
  }: LookupRecordSuccessorParams): Promise<RecordSuccessor> => {
    try {
      const result = checkedFetchResult(
        await mux.fetchTopic({
          topicID: commits,
          after: record.attempt.expectedHead ?? undefined,
          limit: 1,
        }),
      )
      return classifyRecordSuccessor({
        commitDigest: toB64U(record.identity),
        page: { ...result, after: record.attempt.expectedHead },
      })
    } catch {
      return { kind: 'open' }
    }
  }

  type AttemptBodyParams = {
    trigger: RecoveryTrigger
    generation: number
    port: GroupMLS
    commits: string
    rendezvous: string
    recoveryJournal: RecoveryJournal
  }

  const attemptBody = async ({
    trigger,
    generation,
    port,
    commits,
    rendezvous,
    recoveryJournal,
  }: AttemptBodyParams): Promise<{ advanced: boolean }> => {
    assertLive()
    const attemptID = newPublishID()
    const base = { groupID: commits, attemptID, trigger }
    const failed = (
      reason: RecoveryFailureReason,
      details: RecoveryFailureDetails = {},
    ): { advanced: false } => {
      if (reason === 'renewal-required') renewalRequiredEpoch = crypto.epoch()
      if (reason === 'refused') refusalHeld = true
      if (reason === 'renewal-required' || reason === 'refused') clearRecoveryRetry()
      if (reason === 'unconfirmed' || reason === 'no-responder' || reason === 'deadline')
        retryRecovery()
      emitRecovery({ ...base, phase: 'failed', reason, ...details })
      return { advanced: false }
    }
    const owner: { discard: (() => void) | null } = { discard: null }
    let refusals = 0
    try {
      const anchored = (await port.hubAnchor()) != null
      state.recoveryResumed = false
      state.recoveryFreshRequested = false
      const started = await runSerial(async () => {
        if (state.recoveryGeneration !== generation && !isStranded() && !state.healRequested)
          return 'advanced'
        queueMicrotask(() =>
          notifyHost<RecoveryEvent>((value) => params.onRecovery?.(value), {
            ...base,
            phase: 'started',
          }),
        )
        if (await replayJournal()) await rebuildEpoch()
        if (state.recoveryResumed) return 'advanced'
        if (state.recoveryFreshRequested) return 'waiting'
        assertLive()
        if (recoveryBlock() != null) throw recoveryBlock()
        if (state.pendingRecoveryClear != null)
          throw new Error('Recovery publication clear is pending')
        if (await ensureLedger(monotonicNow() + recoveryTimeoutMs)) await finalizeBootstrap(port)
        assertLive()
        return 'continue'
      })
      if (started === 'advanced') return { advanced: true }
      if (started === 'waiting') return failed('unconfirmed', { advisory: [] })
      if (anchored && mux.chain == null)
        throw new Error('Delegated recovery requires a chain capability')

      const deadline = monotonicNow() + recoveryDeadlineMs
      let prepared = false
      while (monotonicNow() < deadline) {
        const publication = await runSerial(async () => {
          if (await replayJournal()) await rebuildEpoch()
          if (recoveryBlock() != null) throw recoveryBlock()
          if (!state.anchorRecoveryPending) {
            state.healRequested = false
            if (!anchored) await reconcileCommits()
          }
          assertLive()

          let candidate = state.pendingRecovery
          if (candidate == null) {
            const stored = await recoveryJournal.get()
            const previous = stored == null ? null : openRecord(stored)
            if (
              previous != null &&
              (!previous.abandoned ||
                (!anchored &&
                  previous.attempt.freshIn === state.recoverySession &&
                  previous.publishID !== expiredRecoveryPublication))
            ) {
              return failed('unconfirmed', { advisory: [] })
            }
            let expectedHead: string | null = anchored ? null : await readCommitHead(commits)
            assertLive()

            if (!prepared) {
              prepared = true
              if ((await port.prepareRecovery()) === 'renewal-required')
                return failed('renewal-required')
              assertLive()
            }
            const requestID = newPublishID()
            const requestKeyLifetimeMs = Math.max(
              MIN_RECOVERY_REQUEST_KEY_LIFETIME_MS,
              recoveryDeadlineMs,
            )
            const requestKeyExpiresAt = monotonicNow() + requestKeyLifetimeMs
            let creationSettled = false
            let discardAfterCreation = false
            const discardRequest = registerRecoveryDiscard(() => {
              if (creationSettled) rawMLS?.discardRecoveryRequest(requestID)
              else discardAfterCreation = true
            })
            owner.discard = discardRequest
            let request: Uint8Array
            try {
              request = await port.createRecoveryRequest({
                purpose: 'rejoin',
                requestID,
                deadlineMs: requestKeyLifetimeMs,
              })
            } finally {
              creationSettled = true
              if (discardAfterCreation)
                notifyHost(
                  () => boundary.cleanup(() => rawMLS?.discardRecoveryRequest(requestID)),
                  undefined,
                )
            }
            assertLive()
            const outcome = await requestGroupInfo({
              request,
              requestID,
              topicID: rendezvous,
              deadline,
            })
            if (outcome.kind === 'disposed' || state.disposed)
              throw new PeerDisposedError('Peer is disposed')
            if (outcome.kind === 'publish-failed') throw outcome.error
            if (outcome.kind === 'timeout') {
              discardRequest()
              owner.discard = null
              return failed(outcome.atDeadline ? 'deadline' : 'no-responder')
            }

            if (!anchored) await reconcileCommits()
            assertLive()
            let pending: AppliedRecovery
            try {
              pending = await port.applyRecovery({ sealed: outcome.sealed, requestID })
              if (pending != null && !('renewalRequired' in pending)) {
                const rawPending = pending
                const discardCandidate = registerRecoveryDiscard(() => rawPending.onDiscarded())
                owner.discard = () => {
                  discardCandidate()
                  discardRequest()
                }
                if (state.disposed) owner.discard()
                pending = wrapPendingRecovery(boundary, rawPending)
              }
            } catch {
              pending = null
            }
            assertLive()
            if (pending == null || 'renewalRequired' in pending) {
              owner.discard?.()
              owner.discard = null
              return pending == null ? null : failed('renewal-required')
            }

            state.inFlightEntries = [
              ...new Set([
                ...(state.inFlightEntries ?? state.awaitingBootstrap?.entries ?? []),
                ...(await port.getLedger()),
                ...(state.anchorRecoveryPending ? ((await journal?.get())?.bodies ?? []) : []),
              ]),
            ]
            assertLive()
            const inFlight = state.inFlightEntries

            const publishID = newPublishID()
            const epochBeforeRejoin = await port.readEpoch()
            const headBeforeRejoin = state.reconciledHead
            const verified = await port.verifyRecoveryRequest(request)
            if (verified == null) throw new Error('The recovery request did not verify')
            let delegated: RecoveryAttempt['delegated'] = null
            if (anchored) {
              const delegation = pending.delegated
              if (delegation == null || mux.chain == null)
                throw new Error('Missing recovery delegation')
              const chainID = toB64U(delegation.chainID)
              const parent = toB64U(delegation.parent)
              const info = await mux.chain.info({ chainID, nodes: [parent] })
              assertLive()
              const status = info.nodes?.find((node) => node.nodeID === parent)
              if (status == null) throw new Error('Missing delegated parent in chain info')
              if (status.state !== 'live') {
                owner.discard?.()
                owner.discard = null
                return ++refusals >= 3 ? failed('unconfirmed', { advisory: [] }) : null
              }
              expectedHead = status.head
              const rotation = await pending.signRotation({
                chainID: delegation.chainID,
                committerDID: localDID,
                commitTopic: commits,
                expectedHead,
                publishID,
              })
              assertLive()
              delegated = {
                chainID,
                parent,
                child: toB64U(delegation.child),
                rotation: encodeSignedHubStatement(rotation.signed),
                delegation: delegation.delegation,
                notAfter: delegation.notAfter,
              }
            }
            const attempt: RecoveryAttempt = {
              expectedHead,
              commit: pending.commit,
              epoch: pending.epoch,
              requestID,
              request,
              freshIn:
                !anchored && (freshSpent || previous?.abandoned)
                  ? (state.recoverySession ?? null)
                  : null,
              delegated,
            }
            const record: OpenRecoveryRecord = {
              publishID,
              identity: recoveryIdentity(pending.commit),
              content: encodeRecoveryAttempt(attempt),
              position: null,
              fingerprint: null,
              abandoned: false,
              attempt,
            }
            if (state.recoveryFlow != null) {
              const flow = state.recoveryFlow
              return {
                completeAnchored: async () => {
                  state.recoveryRequestKey = { requestID, expiresAt: requestKeyExpiresAt }
                  state.recoveryFreshRequested = false
                  state.recoveryConfirmation = undefined
                  state.recoveryFlowRunning = true
                  let advanced: boolean
                  try {
                    advanced = await flow.attempt({ record, pending })
                    owner.discard = null
                  } finally {
                    state.recoveryFlowRunning = false
                    if (flow.owns(record.publishID)) owner.discard = null
                  }
                  if (advanced) {
                    state.stranded = false
                    state.healRequested = false
                    state.unresolvedRecoveryPublication = false
                    closeEpisode()
                    state.recoveryGeneration++
                    clearRecoveryRetry()
                    emitRecovery({ ...base, phase: 'succeeded' })
                  }
                  if (advanced) return { advanced: true }
                  const confirmation = lastRecoveryConfirmation()
                  if (confirmation?.kind === 'refused') {
                    const { refusal, responder } = confirmation
                    if (['binding', 'lapse', 'floor'].includes(refusal))
                      return failed('renewal-required')
                    return failed('refused', { refusal, responder })
                  }
                  if (state.recoveryFreshRequested) {
                    clearRecoveryRetry()
                    state.healRequested = false
                    return ++refusals >= 3 ? failed('unconfirmed', { advisory: [] }) : null
                  }
                  return failed('unconfirmed', { advisory: [] })
                },
              }
            }
            await recoveryJournal.put({
              publishID,
              identity: record.identity,
              content: record.content,
            })
            assertLive()
            if (!anchored && previous?.abandoned) freshSpent = true
            candidate = {
              record,
              pending,
              groupID: verified.groupID,
              inFlight,
              epochBeforeRejoin,
              headBeforeRejoin,
              requestKeyExpiresAt,
              discard: owner.discard,
            }
            expiredRecoveryPublication = null
            state.pendingRecovery = candidate
            owner.discard = null
          }
          const { record, pending } = candidate
          if (record.position == null) {
            const publish = await recoveryPublish(record, commits)
            const delegated = record.attempt.delegated
            if (delegated != null) {
              const chain = mux.chain
              if (chain == null) throw new Error('Delegated recovery requires a chain capability')
              const result = await publishDelegatedAttempt({ record, chain, publish })
              assertLive()
              if (result.kind === 'refused') {
                await retainUnadoptedIntent(record, recoveryJournal)
                await recoveryJournal.clear(record.publishID)
                candidate.discard()
                state.pendingRecovery = null
                return ++refusals >= 3 ? failed('unconfirmed', { advisory: [] }) : null
              }
              record.position = result.position
            } else {
              try {
                record.position = (await publish()).sequenceID
              } catch (error) {
                if (state.disposed)
                  throw new PeerDisposedError('Peer is disposed', { cause: error })
                if (!isHeadMismatch(error)) throw error
                const successor = await lookupRecordSuccessor({ record, commits })
                if (successor.kind === 'lost') {
                  await recoveryJournal.clear(record.publishID)
                  candidate.discard()
                  state.pendingRecovery = null
                  return null
                }
                if (successor.kind !== 'found') return failed('unconfirmed', { advisory: [] })
                record.position = successor.position
              }
            }
          }
          assertLive()
          await markRecoveryPublished(candidate, recoveryJournal)
          const key = await pending.confirmationKey({
            position: record.position,
            commitDigest: toB64U(record.identity),
          })
          return {
            ...candidate,
            sequenceID: record.position,
            commitDigest: toB64U(record.identity),
            requestID: record.attempt.requestID,
            request: record.attempt.request,
            key,
          }
        })
        if (publication == null) continue
        if ('completeAnchored' in publication && publication.completeAnchored != null) {
          const outcome = await publication.completeAnchored()
          if (outcome == null) continue
          return outcome
        }
        if ('advanced' in publication && publication.advanced != null)
          return { advanced: publication.advanced }
        if (!('sequenceID' in publication)) throw new Error('Missing recovery publication')
        const {
          record,
          pending,
          sequenceID,
          commitDigest,
          key,
          requestID,
          request,
          groupID,
          epochBeforeRejoin,
          headBeforeRejoin,
          inFlight,
        } = publication
        const confirmation = await waitForRecoveryConfirmation({
          monotonicNow,
          port,
          pending,
          groupID,
          requestID,
          position: sequenceID,
          commitDigest,
          key,
          deadline,
          timeoutMs: recoveryTimeoutMs,
          waiters: confirmationWaiters,
          send: () =>
            mux.publish({
              topicID: rendezvous,
              payload: encodeHandshakeFrame({
                kind: HANDSHAKE_KIND.recoveryConfirmRequest,
                payload: encodeRecoveryConfirmRequest({
                  requestID,
                  request,
                  position: sequenceID,
                  commitDigest,
                }),
              }),
            }),
        })
        assertLive()
        if (confirmation.kind !== 'confirmed') {
          if (confirmation.kind === 'superseded' || confirmation.kind === 'refused') {
            await runSerial(async () => {
              await recoveryJournal.markAbandoned({
                publishID: record.publishID,
                position: sequenceID,
              })
              abandoned.set(sequenceID, record.identity)
              record.abandoned = true
              publication.discard()
              state.pendingRecovery = null
            })
          }
          if (
            confirmation.kind === 'refused' &&
            ['binding', 'lapse', 'floor'].includes(confirmation.refusal)
          ) {
            pending.markBindingUnusable()
            state.pendingRecovery = null
            return failed('renewal-required')
          }
          if (confirmation.kind === 'superseded') {
            if (anchored && ++refusals >= 3) return failed('unconfirmed', { advisory: [] })
            continue
          }
          if (confirmation.kind === 'refused') {
            return failed('refused', {
              refusal: confirmation.refusal,
              responder: confirmation.responder,
            })
          }
          if (
            confirmation.kind === 'unconfirmed' &&
            record.position != null &&
            monotonicNow() >= publication.requestKeyExpiresAt
          ) {
            await runSerial(async () => {
              if (state.retryRecoveryAdoption != null || state.pendingRecovery?.record !== record)
                return
              try {
                await recoveryJournal.markAbandoned({
                  publishID: record.publishID,
                  position: sequenceID,
                })
              } catch {
                return
              }
              abandoned.set(sequenceID, record.identity)
              record.abandoned = true
              expiredRecoveryPublication = anchored ? null : record.publishID
              publication.discard()
              state.pendingRecovery = null
            })
          }
          if (confirmation.kind === 'error') throw confirmation.error
          if (confirmation.kind === 'disposed') throw new PeerDisposedError('Peer is disposed')
          return failed('unconfirmed', { advisory: confirmation.advisory })
        }
        return await runSerial(async () => {
          if (
            recoveryBlock() != null ||
            state.pendingRecovery?.record !== record ||
            (await port.readEpoch()) !== epochBeforeRejoin ||
            state.reconciledHead !== headBeforeRejoin ||
            (!state.anchorRecoveryPending && journal != null && (await journal.get()) != null) ||
            (state.anchorPending != null && !state.anchorRecoveryPending)
          ) {
            return failed('unconfirmed', { advisory: [] })
          }

          const rejoinedAtEpoch = (await port.readCommitHeader(pending.commit))?.epoch
          assertLive()
          state.retryRecoveryAdoption = async () => {
            await updateIntent(recoveryJournal, (current) =>
              mergeOwedIntent({
                current,
                awaiting: { publishID: record.publishID, attemptID, trigger, entries: inFlight },
              }),
            )
            await advanceHandle({
              port,
              ratchet: async () => {
                let accepted = false
                try {
                  await pending.onAccepted()
                  accepted = true
                } finally {
                  if (accepted || (await port.readEpoch()) !== epochBeforeRejoin) {
                    if (rejoinedAtEpoch != null) {
                      appliedByEpoch.set(rejoinedAtEpoch, {
                        sequenceID,
                        digest: digestAppliedCommit(pending.commit),
                      })
                    }
                    state.stranded = false
                    state.rejoinRuntimeNeedsBuild = true
                  }
                }
              },
              identity: {
                epochAfter: pending.epoch,
                forced: true,
                advance: digestAppliedCommit(pending.commit),
                recovery: true,
              },
              floorPosition: asLogPosition(sequenceID),
            })
            assertLive()
            const accepted = asLogPosition(sequenceID)
            state.reconciledHead = accepted
            state.commitLogHead = accepted
            const deferred = await journal?.get()
            if (deferred != null) await journal?.clear(deferred.publishID)
            state.healRequested = false
            await rebuildEpoch()
            state.rejoinRuntimeNeedsBuild = false
            assertLive()
            state.pendingRecoveryClear = record.publishID
            try {
              await recoveryJournal.clear(record.publishID)
              state.pendingRecoveryClear = null
            } catch {}
            publication.discard()
            state.pendingRecovery = null
            state.unresolvedRecoveryPublication = false
            state.retryRecoveryAdoption = null
          }
          await state.retryRecoveryAdoption()

          if (!(await ensureLedger(deadline))) {
            assertLive()
            state.healRequested = true
            state.bootstrapHealRequested = true
            return failed('bootstrap-failed')
          }
          assertLive()

          await settleHeldEntries({
            port,
            bootstrapEntries: state.awaitingBootstrap?.entries ?? inFlight,
          })
          state.bootstrapHealRequested = false
          state.recoveryGeneration += 1
          clearRecoveryRetry()
          recoveryBackoff = 1000
          closeEpisode()
          requestAppPull()
          emitRecovery({ ...base, phase: 'succeeded' })
          return { advanced: true }
        })
      }
      return failed('deadline')
    } catch (error) {
      owner.discard?.()
      if (
        (error instanceof RecoveryConsistencyError || error instanceof RecoveryRecordError) &&
        recoveryBlock() !== error
      )
        blockRecovery(error)
      if (state.disposed || error instanceof PeerDisposedError) {
        emitRecovery({ ...base, phase: 'failed', reason: 'disposed' })
        throw error instanceof PeerDisposedError ? error : new PeerDisposedError('Peer is disposed')
      }
      retryRecovery()
      if (error instanceof RecoveryConsistencyError || error instanceof RecoveryRecordError)
        reportBlock(
          error,
          error === state.intentBlock
            ? 'intent'
            : error instanceof RecoveryConsistencyError
              ? 'consistency'
              : 'record',
          true,
        )
      emitRecovery({ ...base, phase: 'failed', reason: 'error', error })
      throw error
    }
  }

  const runRecovery = (trigger: RecoveryTrigger): Promise<{ advanced: boolean }> => {
    if (trigger === 'automatic' && (recoveryBlock() != null || renewalHeld() || refusalHeld))
      return Promise.resolve({ advanced: false })
    if (state.activeRecovery != null) return state.activeRecovery
    const generation = state.recoveryGeneration
    let attempt: Promise<{ advanced: boolean }> | undefined
    attempt = (async (): Promise<{ advanced: boolean }> => {
      await ready
      assertLive()
      if (mls == null || state.commitTopicID == null || state.rendezvousTopicID == null) {
        return { advanced: false }
      }
      const port = mls
      const commits = state.commitTopicID
      const rendezvous = state.rendezvousTopicID
      try {
        return await attemptBody({
          trigger,
          generation,
          port,
          commits,
          rendezvous,
          recoveryJournal,
        })
      } finally {
        if (state.activeRecovery === attempt) state.activeRecovery = null
        flushHostOutbox()
      }
    })()
    state.activeRecovery = attempt
    void attempt.then(
      () => {
        if (state.activeRecovery === attempt) state.activeRecovery = null
      },
      () => {
        if (state.activeRecovery === attempt) state.activeRecovery = null
      },
    )
    return attempt
  }

  const recover = async (): Promise<{ advanced: boolean; reenact: Array<string> }> => {
    state.consistencyBlock = null
    reportedBlocks.delete('consistency')
    renewalRequiredEpoch = null
    refusalHeld = false
    if (recoveryRetryTimer != null) state.healRequested = true
    clearRecoveryRetry()
    const { advanced } = await runRecovery('consumer')
    const reenact = await drainOwed()
    return { advanced, reenact }
  }

  const healIfRequested = async (): Promise<void> => {
    if (
      state.disposed ||
      !state.healRequested ||
      state.activeRecovery != null ||
      recoveryBlock() != null ||
      renewalHeld() ||
      refusalHeld
    )
      return
    state.healRequested = false
    try {
      await runRecovery('automatic')
    } catch {}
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

  const composeAnchored = async (group: HubGroupIdentity): Promise<void> => {
    if (
      mls == null ||
      journal == null ||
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
    const commitJournal = journal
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
      getIntent: async () => {
        if (intentUncertain) await loadIntent()
        if (state.intentBlock != null) throw state.intentBlock
        return owedIntent == null ? null : encodeOwedIntent(owedIntent)
      },
      putIntent: (bytes) => updateIntent(recoveryJournal, () => decodeOwedIntent(bytes)),
      clearIntent: () => updateIntent(recoveryJournal, () => null),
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
        const result = await advanceHandle({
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
                recordCommitOutcome(position, {
                  kind: 'applied',
                  commitDigest: digest,
                  ...(await port.confirmationKey({ position, commitDigest: digest })),
                })
              else
                recordCommitOutcome(position, {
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
              listener: onRendezvousMessage,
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
          runInLane: runSerial,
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
      runInLane: runSerial,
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
      runInLane: runSerial,
      mls: port,
      journal: recoveryRecords,
      walker: incoming,
      proofs: manager,
      mux,
      commitTopicID: group.commitTopicID,
      signal: abort.signal,
      publish: async (record) => ({
        position: (await (await recoveryPublish(record, group.commitTopicID))()).sequenceID,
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
          waiters: confirmationWaiters,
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
        await updateIntent(recoveryJournal, (current) =>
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
        await advanceHandle({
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
        if (state.activeRecovery == null) retryRecovery()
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
      await loadIntent()
    }
    await journal?.get()
    const stored = await slots?.load()
    if (state.disposed) return
    if (stored != null) {
      state.anchor = stored.anchor
      state.anchorPending = stored.pending
      if (mls != null) await resolveAnchorRotation({ port: mls, initial: true })
    } else {
      await captureAnchor()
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
        await runSerial(async () => {
          if (state.disposed) return
          if (await replayJournal()) await rebuildEpoch()
          if (state.disposed) return
          await ensureLedger(monotonicNow() + recoveryTimeoutMs)
          if (state.disposed) return
          await reconcileCommits()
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
    void healIfRequested()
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
      await runSerial(async () => {
        assertLive()
        await appLane.dropFrame(topicID, position)
        assertLive()
        if (await replayJournal()) await rebuildEpoch()
        await ensureLedger(monotonicNow() + recoveryTimeoutMs)
        await reconcileCommits()
      })
      await healIfRequested()
      assertLive()
    },
    commit,
    replay,
    recover,
    resync: async () => {
      await ready
      assertLive()
      if (state.lifecycle != null) await state.lifecycle.check({ trigger: 'reconnect' })
      else await runSerial(() => rebuildEpoch())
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
          await commitTail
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
      finishSealBarrier()
      state.appOutboxAcceptance?.close()
      state.logDelivery?.close()
      clearRecoveryRetry()
      for (const discard of pendingCommitDiscards) discard()
      for (const discard of recoveryDiscards) discard()
      boundary.close()
      abortPendingRestore?.()
      if (pendingRestoreTimer != null) clearTimeout(pendingRestoreTimer)
      appLane.dispose()
      if (appPullTimer != null) clearTimeout(appPullTimer)
      if (ledgerRetryTimer != null) clearTimeout(ledgerRetryTimer)
      ledgerRetryTimer = undefined
      appPullTimer = undefined
      for (const resolve of appPullWaiters) resolve()
      appPullWaiters.clear()
      mux.suspendPublishing()
      for (const finish of [...ledgerGatherFinishes]) finish()
      for (const waiter of confirmationWaiters.values()) waiter.dispose()
      commitOutcomes.clear()
      verdictCache.clear()
      for (const timer of verdictTimers) clearTimeout(timer)
      verdictTimers.clear()
      disposePromise = (async () => {
        await Promise.race([settled, pendingRestoreAborted])
        await Promise.allSettled([...inFlightBootstraps])
        state.commitUnsubscribe?.()
        state.rendezvousUnsubscribe?.()
        for (const waiter of recoveryWaiters.values()) waiter({ kind: 'disposed' })
        recoveryWaiters.clear()
        for (const timer of recoveryTimers.values()) clearTimeout(timer)
        for (const timer of pendingReplies.values()) clearTimeout(timer)
        for (const timer of pendingLedgerReplies) clearTimeout(timer)
        recoveryTimers.clear()
        pendingReplies.clear()
        pendingLedgerReplies.clear()
        ledgerWaiters.clear()
        suppressedRequests.clear()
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
