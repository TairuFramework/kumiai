import type { ProtocolDefinition } from '@enkaku/protocol'
import { encodeSignedHubStatement } from '@kumiai/hub-chain'
import { toB64U } from '@sozai/codec'
import { hasCategory } from '@sozai/error'

import { type AppliedCommit, digestAppliedCommit } from './classify.js'
import { isHeadMismatch } from './commit.js'
import { type AppliedRecovery, type GroupMLS, isRecoveryCandidateRefused } from './crypto.js'
import { asLogPosition } from './cursor.js'
import { asDisposed, asUnknownOutcome, PeerDisposedError } from './errors.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import { type HostBoundary, wrapPendingRecovery } from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import type { HubMux } from './hub-mux.js'
import type { AnchorRotation } from './peer-anchor-rotation.js'
import type { CommitLane } from './peer-commit-lane.js'
import type { CommitWalk } from './peer-commit-walk.js'
import type { PeerLane } from './peer-lane.js'
import type { LedgerBootstrap } from './peer-ledger-bootstrap.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { RecoveryRecord } from './peer-recovery-record.js'
import type { PeerRendezvous } from './peer-rendezvous.js'
import type { PeerState } from './peer-state.js'
import type {
  GroupPeerMLSParams,
  GroupPeerParams,
  RecoveryEvent,
  RecoveryFailureDetails,
  RecoveryFailureReason,
  RecoveryTrigger,
} from './peer-types.js'
import { encodeRecoveryConfirmRequest } from './recovery.js'
import { type ConfirmationOutcome, waitForRecoveryConfirmation } from './recovery-confirmation.js'
import type { RecoveryJournal } from './recovery-journal.js'
import { mergeOwedIntent } from './recovery-journal.js'
import { publishDelegatedAttempt, RecoveryConsistencyError } from './recovery-publication.js'
import {
  encodeRecoveryAttempt,
  type OpenRecoveryRecord,
  openRecoveryRecord as openRecord,
  type RecoveryAttempt,
  RecoveryRecordError,
  recoveryIdentity,
} from './recovery-record.js'

const MIN_RECOVERY_REQUEST_KEY_LIFETIME_MS = 120_000

export type RecoveryHost = Pick<
  GroupPeerParams<Record<string, ProtocolDefinition>>,
  'crypto' | 'onRecovery'
> &
  (
    | Pick<GroupPeerMLSParams, 'mls' | 'recoveryJournal'>
    | {
        mls?: undefined
        recoveryJournal?: undefined
      }
  )

export type RecoveryParams = {
  state: PeerState
  host: RecoveryHost
  rawMLS: GroupMLS | undefined
  boundary: HostBoundary
  lane: PeerLane
  mux: HubMux
  owed: OwedIntent
  handshakes: PeerRendezvous
  ledgerBootstrap: LedgerBootstrap
  anchorRotation: AnchorRotation
  commitWalk: CommitWalk
  commitLane: CommitLane
  recoveryRecord: RecoveryRecord
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  abandoned: Map<string, Uint8Array>
  reportedBlocks: Map<string, string | null>
  localDID: string
  newPublishID: () => string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  recoveryDeadlineMs: number
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  owePass: () => void
  requestAppPull: () => void
  assertLive: () => void
  isStranded: () => boolean
  isLogClosed: () => boolean
  assertLogOpen: () => void
}

export type Recovery = {
  recoveryBlock: () => PeerState['recordBlock'] | PeerState['consistencyBlock']
  blockRecovery: (
    error: RecoveryConsistencyError | RecoveryRecordError,
    source?: 'record' | 'intent',
  ) => void
  clearRecoveryRetry: () => void
  retryRecovery: () => void
  endRefusedAttempt: () => void
  queueFresh: () => void
  recover: () => Promise<{ advanced: boolean; reenact: Array<string> }>
  healIfRequested: () => Promise<void>
  discardRecoveries: () => void
}

export function createRecovery(params: RecoveryParams): Recovery {
  const {
    state,
    host,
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
    ready,
    replayJournal,
    rebuildEpoch,
    owePass,
    requestAppPull,
    assertLive,
    isStranded,
    isLogClosed,
    assertLogOpen,
  } = params
  const { crypto, mls, recoveryJournal } = params.host
  const lastRecoveryConfirmation = (): ConfirmationOutcome | undefined => state.recoveryConfirmation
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
  let refusalHeld = false
  let freshSpent = false
  let replaceablePublication: { publishID: string; refused: boolean } | null = null
  let attemptRefused = false
  let recoveryRetryTimer: ReturnType<typeof setTimeout> | undefined
  const recoveryBlock = () => state.recordBlock ?? state.consistencyBlock ?? state.intentBlock
  type ReportBlockParams = {
    error: RecoveryConsistencyError | RecoveryRecordError
    source: 'record' | 'intent' | 'consistency'
    ownFailure?: boolean
  }
  const reportBlock = ({ error, source, ownFailure = false }: ReportBlockParams): void => {
    if (reportedBlocks.has(source) && reportedBlocks.get(source) === error.publishID) return
    if (state.commitTopicID == null || (state.activeRecovery != null && !ownFailure)) return
    reportedBlocks.set(source, error.publishID)
    if (ownFailure) return
    lane.emitRecovery({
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
    reportBlock({
      error,
      source: error instanceof RecoveryConsistencyError ? 'consistency' : source,
    })
  }
  let recoveryBackoff = 1000
  let adoptions = 0
  let queuedFresh: { epoch: number; heal: boolean } | null = null
  const clearRecoveryRetry = (): void => {
    if (recoveryRetryTimer != null) clearTimeout(recoveryRetryTimer)
    recoveryRetryTimer = undefined
  }
  const freshCaughtUp = (): boolean =>
    queuedFresh != null &&
    state.recoveryFreshRequested &&
    crypto.epoch() > queuedFresh.epoch &&
    !isStranded() &&
    !state.stranded &&
    recoveryBlock() == null &&
    !state.anchorRecoveryPending &&
    !state.bootstrapHealRequested &&
    !state.unresolvedRecoveryPublication &&
    state.pendingRecoveryClear == null &&
    state.awaitingBootstrap == null &&
    state.floor.covered
  const settleFresh = (): void => {
    if (queuedFresh?.heal) state.healRequested = false
    queuedFresh = null
    state.recoveryFreshRequested = false
    clearRecoveryRetry()
    recoveryBackoff = 1000
  }
  const retryRecovery = (): void => {
    if (queuedFresh != null && !state.healRequested) queuedFresh = { ...queuedFresh, heal: false }
    if (state.disposed || isLogClosed() || renewalHeld() || refusalHeld) return
    if (recoveryBlock() != null) {
      state.healRequested = true
      return
    }
    if (recoveryRetryTimer != null) return
    recoveryRetryTimer = setTimeout(() => {
      recoveryRetryTimer = undefined
      if (state.disposed || renewalHeld() || refusalHeld || state.activeRecovery != null) return
      if (freshCaughtUp()) settleFresh()
      else state.healRequested = true
      void healIfRequested()
    }, recoveryBackoff)
    recoveryBackoff = Math.min(recoveryBackoff * 2, 60_000)
  }
  const endRefusedAttempt = (): void => {
    attemptRefused = true
  }
  const queueFresh = (): void => {
    queuedFresh = {
      epoch: crypto.epoch(),
      heal: !state.healRequested || queuedFresh?.heal === true,
    }
    state.recoveryFreshRequested = true
    state.healRequested = true
    if (state.activeRecovery == null) retryRecovery()
  }
  let renewalRequiredEpoch: number | null = null
  const renewalHeld = (): boolean => {
    if (renewalRequiredEpoch != null && crypto.epoch() !== renewalRequiredEpoch)
      renewalRequiredEpoch = null
    return renewalRequiredEpoch != null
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
      lane.emitRecovery({ ...base, phase: 'failed', reason, ...details })
      return { advanced: false }
    }
    const owner: { discard: (() => void) | null } = { discard: null }
    const endClosed = (): { advanced: false } => {
      owner.discard?.()
      owner.discard = null
      return failed('log-closed')
    }
    let refusals = 0
    let hasOnlyBootstrapLeft = false
    try {
      const anchored = (await port.hubAnchor()) != null
      state.recoveryResumed = false
      state.recoveryFreshRequested = false
      queuedFresh = null
      const started = await lane.runSerial(async () => {
        if (
          !isLogClosed() &&
          state.recoveryGeneration !== generation &&
          !isStranded() &&
          !state.healRequested
        )
          return 'advanced'
        queueMicrotask(() =>
          notifyHost<RecoveryEvent>((value) => host.onRecovery?.(value), {
            ...base,
            phase: 'started',
          }),
        )
        if (await replayJournal()) await rebuildEpoch()
        if (isLogClosed()) return 'log-closed'
        if (state.recoveryResumed) return 'advanced'
        if (attemptRefused) {
          if (!state.anchorRecoveryPending) state.healRequested = false
          return 'waiting'
        }
        if (state.recoveryFreshRequested) return 'waiting'
        assertLive()
        if (recoveryBlock() != null) throw recoveryBlock()
        if (state.pendingRecoveryClear != null)
          throw new Error('Recovery publication clear is pending')
        if (await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs))
          await ledgerBootstrap.finalizeBootstrap(port)
        assertLive()
        if (isLogClosed()) return 'log-closed'
        return 'continue'
      })
      if (started === 'log-closed') return endClosed()
      if (started === 'advanced') return { advanced: true }
      if (started === 'waiting') return failed('unconfirmed', { advisory: [] })
      if (anchored && mux.chain == null)
        throw new Error('Delegated recovery requires a chain capability')

      const deadline = monotonicNow() + recoveryDeadlineMs
      let prepared = false
      let asksEveryone = false
      while (monotonicNow() < deadline) {
        const publication = await lane.runSerial(async () => {
          if (await replayJournal()) await rebuildEpoch()
          if (isLogClosed()) return endClosed()
          if (recoveryBlock() != null) throw recoveryBlock()
          if (!state.anchorRecoveryPending) {
            state.healRequested = false
            if (!anchored) await commitWalk.reconcileCommits()
          }
          assertLive()
          if (isLogClosed()) return endClosed()

          let candidate = state.pendingRecovery
          if (candidate == null) {
            const stored = await recoveryJournal.get()
            const previous = stored == null ? null : openRecord(stored)
            if (
              previous != null &&
              (!previous.abandoned ||
                (!anchored &&
                  previous.attempt.freshIn === state.recoverySession &&
                  previous.publishID !== replaceablePublication?.publishID))
            ) {
              return failed('unconfirmed', { advisory: [] })
            }
            if (isLogClosed()) return endClosed()
            let expectedHead: string | null = anchored
              ? null
              : await recoveryRecord.readCommitHead(commits)
            assertLive()

            if (!prepared) {
              prepared = true
              if ((await port.prepareRecovery()) === 'renewal-required')
                return failed('renewal-required')
              assertLive()
            }
            const waitsForTrusted = !anchored && (await port.trustedResponders?.()) != null
            assertLive()
            const requestID = newPublishID()
            const requestKeyLifetimeMs = Math.max(
              MIN_RECOVERY_REQUEST_KEY_LIFETIME_MS,
              recoveryDeadlineMs + recoveryTimeoutMs,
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
                ...(asksEveryone ? { asksEveryone: true as const } : {}),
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
            if (isLogClosed()) return endClosed()
            const replies = handshakes.requestGroupInfo({
              request,
              requestID,
              topicID: rendezvous,
              deadline,
            })
            let pending: AppliedRecovery = null
            let refusedReply = false
            try {
              do {
                const outcome = await replies.next()
                if (outcome.kind === 'disposed' || state.disposed)
                  throw new PeerDisposedError('Peer is disposed')
                if (outcome.kind === 'log-closed' || isLogClosed()) return endClosed()
                if (outcome.kind === 'publish-failed') throw outcome.error
                if (outcome.kind === 'timeout') {
                  discardRequest()
                  owner.discard = null
                  if (refusedReply) asksEveryone = true
                  if (refusedReply && !outcome.atDeadline) return null
                  return failed(outcome.atDeadline ? 'deadline' : 'no-responder')
                }

                if (!anchored) await commitWalk.reconcileCommits()
                assertLive()
                if (isLogClosed()) return endClosed()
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
                refusedReply = pending == null
              } while (refusedReply && (waitsForTrusted || asksEveryone))
            } finally {
              replies.close()
            }
            if (pending == null || 'renewalRequired' in pending) {
              if (pending == null) asksEveryone = true
              owner.discard?.()
              owner.discard = null
              return pending == null ? null : failed('renewal-required')
            }

            const pendingCommit = state.anchorRecoveryPending
              ? await commitLane.journal?.get()
              : null
            state.inFlightEntries = [
              ...new Set([
                ...(state.inFlightEntries ?? state.awaitingBootstrap?.entries ?? []),
                ...(await port.getLedger()),
                ...(pendingCommit == null ||
                pendingCommit.kind === 'renew' ||
                pendingCommit.replay === false
                  ? []
                  : pendingCommit.bodies),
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
            const replacesRefused =
              previous != null &&
              replaceablePublication?.refused === true &&
              previous.publishID === replaceablePublication.publishID
            const spendsFresh = !anchored && previous?.abandoned === true && !replacesRefused
            const attempt: RecoveryAttempt = {
              expectedHead,
              commit: pending.commit,
              epoch: pending.epoch,
              requestID,
              request,
              freshIn: replacesRefused
                ? previous.attempt.freshIn
                : spendsFresh || (!anchored && freshSpent)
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
                    adoptions++
                    state.stranded = false
                    if (!state.anchorRecoveryPending) state.healRequested = false
                    state.unresolvedRecoveryPublication = false
                    lane.closeEpisode()
                    state.recoveryGeneration++
                    clearRecoveryRetry()
                    if (state.anchorRecoveryPending) retryRecovery()
                    lane.emitRecovery({ ...base, phase: 'succeeded' })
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
                    if (!state.anchorRecoveryPending) state.healRequested = false
                    return ++refusals >= 3 ? failed('unconfirmed', { advisory: [] }) : null
                  }
                  return failed('unconfirmed', { advisory: [] })
                },
              }
            }
            if (isLogClosed()) return endClosed()
            await recoveryJournal.put({
              publishID,
              identity: record.identity,
              content: record.content,
            })
            assertLive()
            if (spendsFresh) freshSpent = true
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
            replaceablePublication = null
            state.pendingRecovery = candidate
            owner.discard = null
          }
          const { record, pending } = candidate
          if (record.position == null) {
            const publish = await recoveryRecord.recoveryPublish(record, commits)
            if (isLogClosed()) return endClosed()
            const delegated = record.attempt.delegated
            if (delegated != null) {
              const chain = mux.chain
              if (chain == null) throw new Error('Delegated recovery requires a chain capability')
              const result = await publishDelegatedAttempt({ record, chain, publish })
              assertLive()
              if (result.kind === 'refused') {
                await owed.retainUnadoptedIntent(record, recoveryJournal)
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
                if (state.disposed) throw asDisposed(error, 'RECOVERY_INTERRUPTED')
                if (!isHeadMismatch(error)) throw error
                const successor = await recoveryRecord.lookupRecordSuccessor({ record, commits })
                if (successor.kind === 'lost' || successor.kind === 'trimmed') {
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
          await recoveryRecord.markRecoveryPublished(candidate, recoveryJournal)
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
        if (isLogClosed()) {
          key.fill(0)
          return endClosed()
        }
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
          waiters: handshakes.confirmationWaiters,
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
        if (confirmation.kind === 'log-closed' || isLogClosed()) return endClosed()
        if (confirmation.kind !== 'confirmed') {
          if (confirmation.kind === 'superseded' || confirmation.kind === 'refused') {
            await lane.runSerial(async () => {
              if (isLogClosed()) return
              await recoveryJournal.markAbandoned({
                publishID: record.publishID,
                position: sequenceID,
              })
              abandoned.set(sequenceID, record.identity)
              record.abandoned = true
              publication.discard()
              state.pendingRecovery = null
            })
            if (isLogClosed()) return endClosed()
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
            await lane.runSerial(async () => {
              if (isLogClosed()) return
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
              replaceablePublication = anchored
                ? null
                : { publishID: record.publishID, refused: false }
              publication.discard()
              state.pendingRecovery = null
            })
            if (isLogClosed()) return endClosed()
          }
          if (confirmation.kind === 'error') throw confirmation.error
          if (confirmation.kind === 'disposed') throw new PeerDisposedError('Peer is disposed')
          return failed('unconfirmed', { advisory: confirmation.advisory })
        }
        const bootstrapDeadline =
          monotonicNow() >= deadline ? deadline + recoveryTimeoutMs : deadline
        return await lane.runSerial(async () => {
          if (isLogClosed()) return endClosed()
          if (
            recoveryBlock() != null ||
            state.pendingRecovery?.record !== record ||
            (await port.readEpoch()) !== epochBeforeRejoin ||
            state.reconciledHead !== headBeforeRejoin ||
            (!state.anchorRecoveryPending &&
              commitLane.journal != null &&
              (await commitLane.journal.get()) != null) ||
            (state.anchorPending != null && !state.anchorRecoveryPending)
          ) {
            return failed('unconfirmed', { advisory: [] })
          }

          const rejoinedAtEpoch = (await port.readCommitHeader(pending.commit))?.epoch
          assertLive()
          const advance = digestAppliedCommit(pending.commit)
          const cleanUpRefused = async (): Promise<void> => {
            assertLive()
            await anchorRotation.resolveRefused({ port, advance })
            assertLive()
            await owed.retainUnadoptedIntent(record, recoveryJournal)
            assertLive()
            await recoveryJournal.markAbandoned({
              publishID: record.publishID,
              position: sequenceID,
            })
            assertLive()
            abandoned.set(sequenceID, record.identity)
            record.abandoned = true
            state.pendingRecovery = null
            state.openRecoveryRecord = null
            state.unresolvedRecoveryPublication = false
            publication.discard()
            replaceablePublication = { publishID: record.publishID, refused: true }
            state.retryRecoveryAdoption = null
            endRefusedAttempt()
          }
          const install = async (): Promise<void> => {
            await owed.updateIntent(recoveryJournal, (current) =>
              mergeOwedIntent({
                current,
                awaiting: { publishID: record.publishID, attemptID, trigger, entries: inFlight },
              }),
            )
            await anchorRotation.advanceHandle({
              port,
              ratchet: async () => {
                let accepted = false
                try {
                  await pending.onAccepted()
                  accepted = true
                } catch (error) {
                  if (isRecoveryCandidateRefused(error))
                    state.retryRecoveryAdoption = cleanUpRefused
                  throw error
                } finally {
                  if (accepted || (await port.readEpoch()) !== epochBeforeRejoin) {
                    if (rejoinedAtEpoch != null) {
                      appliedByEpoch.set(rejoinedAtEpoch, {
                        sequenceID,
                        digest: advance,
                      })
                    }
                    state.stranded = false
                    state.commitsUnproven = false
                  }
                }
              },
              identity: {
                epochAfter: pending.epoch,
                forced: true,
                advance,
                recovery: true,
              },
              floorPosition: asLogPosition(sequenceID),
            })
            assertLive()
            const accepted = asLogPosition(sequenceID)
            state.reconciledHead = accepted
            state.commitLogHead = accepted
            const deferred = await commitLane.journal?.get()
            if (deferred != null)
              await commitLane.journal?.clear({
                publishID: deferred.publishID,
                outcome: 'recovered',
              })
            if (!state.anchorRecoveryPending) state.healRequested = false
            await rebuildEpoch()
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
            adoptions++
          }
          state.retryRecoveryAdoption = async () => {
            try {
              await install()
            } catch (error) {
              if (state.retryRecoveryAdoption !== cleanUpRefused) throw error
              await cleanUpRefused()
            }
          }
          await state.retryRecoveryAdoption()
          if (record.abandoned)
            return isLogClosed() ? endClosed() : failed('unconfirmed', { advisory: [] })
          hasOnlyBootstrapLeft = true

          if (!(await ledgerBootstrap.ensureLedger(bootstrapDeadline))) {
            assertLive()
            if (isLogClosed()) return endClosed()
            state.healRequested = true
            state.bootstrapHealRequested = true
            return failed('bootstrap-failed')
          }
          assertLive()

          await ledgerBootstrap.settleBootstrap({
            port,
            attemptID,
            trigger,
            entries: state.awaitingBootstrap?.entries ?? inFlight,
          })
          ledgerBootstrap.bootstrapReported()
          state.bootstrapHealRequested = false
          state.recoveryGeneration += 1
          clearRecoveryRetry()
          if (state.anchorRecoveryPending) retryRecovery()
          recoveryBackoff = 1000
          lane.closeEpisode()
          requestAppPull()
          lane.emitRecovery({ ...base, phase: 'succeeded' })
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
        lane.emitRecovery({ ...base, phase: 'failed', reason: 'disposed' })
        throw error instanceof PeerDisposedError ? error : new PeerDisposedError('Peer is disposed')
      }
      if (!hasOnlyBootstrapLeft || recoveryBlock() != null) retryRecovery()
      if (error instanceof RecoveryConsistencyError || error instanceof RecoveryRecordError)
        reportBlock({
          error,
          source:
            error === state.intentBlock
              ? 'intent'
              : error instanceof RecoveryConsistencyError
                ? 'consistency'
                : 'record',
          ownFailure: true,
        })
      lane.emitRecovery({ ...base, phase: 'failed', reason: 'error', error })
      throw error
    }
  }

  const runRecovery = (trigger: RecoveryTrigger): Promise<{ advanced: boolean }> => {
    if (isLogClosed()) return Promise.resolve({ advanced: false })
    if (trigger === 'automatic' && (recoveryBlock() != null || renewalHeld() || refusalHeld))
      return Promise.resolve({ advanced: false })
    if (state.activeRecovery != null) return state.activeRecovery
    const generation = state.recoveryGeneration
    attemptRefused = false
    let attempt: Promise<{ advanced: boolean }> | undefined
    attempt = (async (): Promise<{ advanced: boolean }> => {
      await ready()
      assertLive()
      if (isLogClosed()) return { advanced: false }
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
        if (state.awaitingBootstrap != null) owePass()
        lane.flush()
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

  const hasOpenPublication = async (): Promise<boolean> => {
    if (state.pendingRecovery != null) return true
    if (recoveryJournal == null) return false
    try {
      const stored = await recoveryJournal.get()
      return stored != null && !stored.abandoned
    } catch {
      return true
    }
  }

  const recover = async (): Promise<{ advanced: boolean; reenact: Array<string> }> => {
    assertLogOpen()
    state.consistencyBlock = null
    reportedBlocks.delete('consistency')
    renewalRequiredEpoch = null
    refusalHeld = false
    if (recoveryRetryTimer != null) state.healRequested = true
    clearRecoveryRetry()
    const adoptedBefore = adoptions
    try {
      const { advanced } = await runRecovery('consumer')
      if (!advanced) assertLogOpen()
      const reenact = await owed.drainOwed()
      return { advanced, reenact }
    } catch (error) {
      if (
        !hasCategory(error, 'unavailable') ||
        (adoptions === adoptedBefore && !(await hasOpenPublication()))
      )
        throw error
      throw asUnknownOutcome(error, 'RECOVERY_INTERRUPTED')
    }
  }

  const healIfRequested = async (): Promise<void> => {
    if (
      state.disposed ||
      isLogClosed() ||
      !state.healRequested ||
      state.activeRecovery != null ||
      recoveryBlock() != null ||
      renewalHeld() ||
      refusalHeld
    )
      return
    if (queuedFresh?.heal && freshCaughtUp()) {
      settleFresh()
      return
    }
    state.healRequested = false
    try {
      await runRecovery('automatic')
    } catch {}
  }

  return {
    recoveryBlock,
    blockRecovery,
    clearRecoveryRetry,
    retryRecovery,
    endRefusedAttempt,
    queueFresh,
    recover,
    healIfRequested,
    discardRecoveries: () => {
      for (const discard of recoveryDiscards) discard()
    },
  }
}
