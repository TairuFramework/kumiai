import type { ProtocolDefinition } from '@enkaku/protocol'
import type { SignedEvent } from '@kokuin/controller'
import { decodeHubStatement, decodeSignedHubStatement, deriveNodeID } from '@kumiai/hub-chain'
import { getHubErrorReason } from '@kumiai/hub-protocol'
import type { HubPublishTransition } from '@kumiai/hub-tunnel'
import { equalBytes } from '@sozai/bytes'
import { toB64U } from '@sozai/codec'
import { hasCategory } from '@sozai/error'

import type { LostOutcome } from './anchored-commit.js'
import { type AppliedCommit, digestAppliedCommit } from './classify.js'
import {
  CommitDeadlineError,
  type CommitJournal,
  isHeadMismatch,
  type JournalEntry,
  JournalEpochError,
  type LaneResult,
  type LostCommit,
  type PendingCommit,
  RecoveryRequiredError,
} from './commit.js'
import { encodeCommitFrame } from './commit-frame.js'
import type { ProcessCommitResult } from './crypto.js'
import { asLogPosition } from './cursor.js'
import { asDisposed, asUnknownOutcome, HubActivationError } from './errors.js'
import { assertFrameFits } from './frame-size.js'
import { encodeHandshakeFrame, HANDSHAKE_KIND } from './handshake.js'
import { type HostBoundary, wrapCommitBuild, wrapPendingCommit } from './host-boundary.js'
import { notifyHost } from './host-notice.js'
import type { HubMux } from './hub-mux.js'
import { sealCommitCompanion } from './ledger-entries.js'
import { checkedFetchResult } from './log-delivery.js'
import type { AnchorRotation } from './peer-anchor-rotation.js'
import type { CommitCursorStore } from './peer-commit-cursor.js'
import type { CommitWalk } from './peer-commit-walk.js'
import type { PeerLane } from './peer-lane.js'
import type { LedgerBootstrap } from './peer-ledger-bootstrap.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerCommitParams, GroupPeerMLSParams, GroupPeerParams } from './peer-types.js'
import { classifyRecordSuccessor, type RecordSuccessor } from './recovery-journal.js'
import { openRecoveryRecord as openRecord } from './recovery-record.js'

const COMMIT_ATTEMPT_CEILING = 1000

export type CommitLaneHost = Pick<GroupPeerParams<Record<string, ProtocolDefinition>>, 'crypto'> &
  (
    | Pick<GroupPeerMLSParams, 'mls' | 'journal' | 'recoveryJournal' | 'adoptJournalled'>
    | {
        mls?: undefined
        journal?: undefined
        recoveryJournal?: undefined
        adoptJournalled?: undefined
      }
  )

export type CommitLaneParams = {
  state: PeerState
  host: CommitLaneHost
  boundary: HostBoundary
  lane: PeerLane
  mux: HubMux
  owed: OwedIntent
  commitCursor: CommitCursorStore
  anchorRotation: AnchorRotation
  commitWalk: CommitWalk
  ledgerBootstrap: LedgerBootstrap
  owePass: () => void
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  newPublishID: () => string
  monotonicNow: () => number
  recoveryTimeoutMs: number
  commitDeadlineMs: number
  ready: () => Promise<void>
  replayJournal: () => Promise<boolean>
  rebuildEpoch: () => Promise<void>
  healIfRequested: () => Promise<void>
  assertLive: () => void
  recoveryBlock: () => PeerState['recordBlock'] | PeerState['consistencyBlock']
  isStranded: () => boolean
  isLogClosed: () => boolean
  assertLogOpen: () => void
  settleClosed: () => Promise<void>
}

type CommitAttempt = { journalled?: string; accepted: boolean }

export function lostCommitOf(entry: JournalEntry, outcome: LostOutcome = 'lost'): LostCommit {
  if (outcome === 'refused') return { kind: entry.kind, journal: entry.journal, refused: true }
  return entry.kind === 'ledger'
    ? { kind: 'ledger', tokens: entry.replay === false ? [] : entry.bodies, journal: entry.journal }
    : { kind: entry.kind, journal: entry.journal }
}

export type FrameCommitParams = {
  controllerChains?: Array<Array<SignedEvent>>
  commit: Uint8Array
  bodies: Array<string>
  tokens: Array<string>
  framedAt: number | null
}

export type AcceptRefusedParams = {
  commit: Uint8Array
  sequenceID: string
  transition?: HubPublishTransition
}

export type RefusedAdoption = {
  install: () => Promise<ProcessCommitResult>
  settle: () => Promise<void>
}

export type CommitLane = {
  journal: CommitJournal | undefined
  logSubmissions: Set<Promise<unknown>>
  heldJournalID: () => string | undefined
  logSendsHeld: () => boolean
  frameCommit: (params: FrameCommitParams) => Promise<{ payload: Uint8Array; epoch: number }>
  acceptRefused: (params: AcceptRefusedParams) => Promise<RefusedAdoption | null>
  replayCommitJournal: () => Promise<boolean>
  commit: (params: GroupPeerCommitParams) => Promise<LaneResult>
  replay: () => Promise<LaneResult>
  takeLost: () => Promise<LaneResult>
  settleLogSubmissions: () => Promise<void>
  discardPendingCommits: () => void
}

export function createCommitLane(params: CommitLaneParams): CommitLane {
  const {
    state,
    boundary,
    lane,
    mux,
    owed,
    commitCursor,
    anchorRotation,
    commitWalk,
    ledgerBootstrap,
    owePass,
    appliedByEpoch,
    newPublishID,
    monotonicNow,
    recoveryTimeoutMs,
    commitDeadlineMs,
    ready,
    replayJournal,
    rebuildEpoch,
    healIfRequested,
    assertLive,
    recoveryBlock,
    isStranded,
    isLogClosed,
    assertLogOpen,
    settleClosed,
  } = params
  const { crypto, mls, journal: hostJournal, recoveryJournal, adoptJournalled } = params.host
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
          readmit: ({ publishID }) => hostJournal.readmit({ publishID }),
          listRefused: async () => {
            const entries = await hostJournal.listRefused()
            if (mls == null || entries.length === 0) return []
            const epoch = await mls.readEpoch()
            return entries.filter((entry) => entry.epoch === epoch)
          },
          acceptRefused: ({ publishID, sequenceID }) =>
            hostJournal.acceptRefused({ publishID, sequenceID }),
          clear: async (params) => {
            await hostJournal.clear(params)
            if (heldJournalID === params.publishID) heldJournalID = undefined
            state.logDelivery?.trigger()
          },
        }
  const logSendsHeld = (): boolean => revokeHolds > 0 || heldJournalID != null
  const settleLogSubmissions = async (): Promise<void> => {
    await Promise.allSettled([...logSubmissions])
  }
  const pendingCommitDiscards = new Set<() => void>()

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

  const acceptRefused = async ({
    commit,
    sequenceID,
    transition,
  }: AcceptRefusedParams): Promise<RefusedAdoption | null> => {
    if (journal == null || adoptJournalled == null) return null
    const digest = digestAppliedCommit(commit)
    const entry = (await journal.listRefused()).find(
      (refused) =>
        digestAppliedCommit(refused.commit) === digest &&
        (refused.transition == null
          ? transition == null
          : transition != null && equalBytes(refused.transition.rotation, transition.rotation)),
    )
    if (entry == null || state.disposed) return null
    const overtaken = await journal.get()
    if (overtaken != null) {
      await journal.clear({ publishID: overtaken.publishID, outcome: 'lost' })
      state.lostCommit = lostCommitOf(overtaken)
    }
    await journal.acceptRefused({ publishID: entry.publishID, sequenceID })
    return {
      install: async () => {
        await adoptJournalled(entry.journal)
        return { advanced: true, epochBefore: entry.epoch, epochAfter: entry.epoch + 1 }
      },
      settle: () => journal.clear({ publishID: entry.publishID, outcome: 'installed' }),
    }
  }

  const replayCommitJournal = async (): Promise<boolean> => {
    state.journalReplayed = true
    if (state.anchorRecoveryPending) return false
    const topicID = state.commitTopicID
    if (mls == null || journal == null || topicID == null) return false
    const entry = await journal.get()
    if (state.disposed || entry == null) return false
    if (entry.holdsLogSends === true) await settleLogSubmissions()
    if (state.disposed) return false
    const loseAttempt = async (outcome: LostOutcome = 'lost'): Promise<false> => {
      await journal.clear({ publishID: entry.publishID, outcome })
      if (state.disposed) return false
      state.lostCommit = lostCommitOf(entry, outcome)
      return false
    }
    const adoptIfLive = async (): Promise<void> => {
      if (state.disposed) return
      await adoptJournalled(entry.journal)
    }

    const handleEpoch = await mls.readEpoch()
    if (state.disposed) return false
    if (entry.acceptedAs == null && handleEpoch > entry.epoch) return loseAttempt()

    const settleAccepted = async (acceptedAs: string): Promise<boolean> => {
      const accepted = asLogPosition(acceptedAs)
      state.reconciledHead = accepted
      state.commitLogHead = accepted
      appliedByEpoch.set(entry.epoch, {
        sequenceID: accepted,
        digest: digestAppliedCommit(entry.commit),
      })
      await anchorRotation.resolveAnchorRotation({ port: mls })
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
      const alignFloor = async (): Promise<void> => {
        const epoch = entry.epoch + 1
        if (state.disposed || state.floor.epoch === epoch || (await mls.readEpoch()) !== epoch)
          return
        state.floor = { epoch, position: accepted, covered: true }
      }
      if (state.hubIdentity == null && handleEpoch > entry.epoch) {
        await commitCursor.saveCommitCursor(accepted)
        await alignFloor()
      } else if (alreadyInstalled) {
        await adoptIfLive()
        await alignFloor()
      } else
        await anchorRotation.advanceHandle({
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
      await journal.clear({ publishID: entry.publishID, outcome: 'installed' })
      await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
      return true
    }

    if (entry.acceptedAs != null) return settleAccepted(entry.acceptedAs)

    if (handleEpoch !== entry.epoch) {
      throw new JournalEpochError(
        `commit replay: the journalled commit was framed at epoch ${entry.epoch}, and this group is now at ${handleEpoch}. A commit is adopted in onAccepted, and nowhere else.`,
      )
    }

    const readSuccessor = async (): Promise<RecordSuccessor> => {
      const page = checkedFetchResult(
        await mux.fetchTopic({ topicID, after: entry.expectedHead ?? undefined, limit: 1 }),
      )
      return classifyRecordSuccessor({
        commitDigest: digestAppliedCommit(entry.commit),
        page: { ...page, after: entry.expectedHead },
      })
    }
    let isOpen: boolean
    if (state.hubIdentity == null) {
      const successor = await readSuccessor()
      if (state.disposed) return false
      if (successor.kind === 'lost') return loseAttempt()
      if (successor.kind === 'found') {
        await journal.markAccepted({
          publishID: entry.publishID,
          sequenceID: successor.position,
        })
        if (state.disposed) return false
        return settleAccepted(successor.position)
      }
      isOpen = successor.kind === 'absent'
    } else {
      if (state.anchoredCommit == null)
        throw new HubActivationError({ phase: 'configuration', cause: 'Missing anchored commits' })
      isOpen = (await state.anchoredCommit.replayState(entry)) === 'open'
      if (state.disposed) return false
    }
    if (isOpen) {
      const verdict = await journal.readmit({ publishID: entry.publishID })
      if (state.disposed) return false
      if (verdict === 'refused') {
        if (state.anchoredCommit == null) return loseAttempt('refused')
        await state.anchoredCommit.rejectHead({ entry, outcome: 'refused' })
        return false
      }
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
            topicID,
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
        if (refusal === 'blocked' && getHubErrorReason(error) == null) {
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
    await anchorRotation.advanceHandle({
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
    await journal.clear({ publishID: entry.publishID, outcome: 'installed' })
    await state.lifecycle?.checkInLane({ trigger: 'adoptedRotation' })
    return true
  }

  const takeLost = async (): Promise<LaneResult> => {
    const lost = state.lostCommit
    state.lostCommit = undefined
    const reenact = await owed.drainOwed()
    return {
      ...(lost != null ? { lost } : {}),
      ...(reenact.length > 0 ? { reenact } : {}),
    }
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
    buildInput: () => Promise<PendingCommit | null>,
    options?: { holdLogSends?: true; controllerChains?: Array<Array<SignedEvent>> },
  ): Promise<LaneResult> => {
    const build = wrapCommitBuild(boundary, buildInput)
    assertLogOpen()
    await ready()
    assertLive()
    assertLogOpen()
    if (state.anchorRecoveryPending)
      throw new RecoveryRequiredError('commit: app anchor requires confirmed recovery')
    if (state.activeRecovery != null) await state.activeRecovery
    if (mls == null || journal == null || state.commitTopicID == null) {
      throw new Error('commit: this peer has no MLS port, so it has no group to commit to')
    }
    const slot = journal
    const topicID = state.commitTopicID
    const mayRun = async (attempt: CommitAttempt): Promise<boolean> => {
      if (attempt.accepted) return true
      if (attempt.journalled == null) return false
      try {
        return (await slot.get())?.publishID === attempt.journalled
      } catch {
        return true
      }
    }
    const commitInLane = async (current: CommitAttempt): Promise<LaneResult> => {
      assertLive()
      if (await replayJournal()) await rebuildEpoch()
      assertLive()
      assertLogOpen()
      const stored = await recoveryJournal.get()
      const recoveryRecord = stored == null || recoveryBlock() != null ? null : openRecord(stored)
      if (
        recoveryRecord != null &&
        !recoveryRecord.abandoned &&
        recoveryRecord.publishID !== state.pendingRecoveryClear
      ) {
        throw new RecoveryRequiredError('commit: a recovery publication is awaiting confirmation')
      }
      const ledgerReady = await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs)
      assertLive()
      assertLogOpen()
      if (!ledgerReady) {
        throw new RecoveryRequiredError(
          'commit: the ledger is incomplete, so this handle rejoined the group and its bootstrap has not completed — its roster has reset, and a commit built now would be judged against a group whose admins it cannot see. It must finish bootstrapping its ledger before it can commit again.',
        )
      }
      await ledgerBootstrap.finalizeBootstrap(mls)
      assertLive()

      const deadline = monotonicNow() + commitDeadlineMs
      for (let attempt = 0; attempt < COMMIT_ATTEMPT_CEILING; attempt++) {
        if (state.walker?.isStranded())
          throw new RecoveryRequiredError('commit: the anchored commit walk requires recovery')
        await commitWalk.reconcileCommits()
        assertLive()
        assertLogOpen()

        if (isStranded() || state.anchorRecoveryPending) {
          throw new RecoveryRequiredError(
            'commit: the log holds a frame this peer cannot reconcile with — its own un-merged commit, or a commit from an epoch ahead of it. It must recover before it can commit again.',
          )
        }

        await mls.prepareCommitBuild?.()
        assertLive()
        const builtEpoch = await mls.readEpoch()
        assertLive()
        let built: PendingCommit | null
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
        if (built == null) return await takeLost()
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
          assertLogOpen()
          current.journalled = publishID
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
            replay: pending.replay,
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
            current.accepted = true
            assertLive()
          } catch (error) {
            if (state.disposed) throw asDisposed(error, 'COMMIT_OUTCOME_UNKNOWN')
            if (!isHeadMismatch(error)) {
              throw error
            }
            await slot.clear({ publishID, outcome: 'rebuilding' })
            current.journalled = undefined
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
          await anchorRotation.advanceHandle({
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
          await slot.clear({ publishID, outcome: 'installed' })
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
    }
    const op = lane.runSerial(async () => {
      const current: CommitAttempt = { accepted: false }
      try {
        return await commitInLane(current)
      } catch (error) {
        if (current.accepted) owePass()
        if (!hasCategory(error, 'unavailable') || !(await mayRun(current))) throw error
        throw asUnknownOutcome(error, 'COMMIT_OUTCOME_UNKNOWN')
      }
    })
    void op
      .catch(() => {})
      .then(() => {
        if (!state.bootstrapHealRequested) return healIfRequested()
      })
    return op
  }

  const replay = async (): Promise<LaneResult> => {
    await ready()
    assertLive()
    return lane.runSerial(async () => {
      if (await replayJournal()) await rebuildEpoch()
      if (mls != null && (await ledgerBootstrap.ensureLedger(monotonicNow() + recoveryTimeoutMs))) {
        await ledgerBootstrap.finalizeBootstrap(mls)
      }
      assertLive()
      if (isLogClosed()) await settleClosed()
      return await takeLost()
    })
  }

  return {
    journal,
    logSubmissions,
    heldJournalID: () => heldJournalID,
    logSendsHeld,
    frameCommit,
    acceptRefused,
    replayCommitJournal,
    commit,
    replay,
    takeLost,
    settleLogSubmissions,
    discardPendingCommits: () => {
      for (const discard of pendingCommitDiscards) discard()
    },
  }
}
