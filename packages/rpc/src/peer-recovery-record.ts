import { equalBytes } from '@sozai/bytes'
import { toB64U } from '@sozai/codec'

import type { AppliedCommit } from './classify.js'
import { isHeadMismatch } from './commit.js'
import type { GroupMLS } from './crypto.js'
import { asLogPosition, type LogPosition } from './cursor.js'
import { PeerErrors } from './error-registry.js'
import type { HubMux } from './hub-mux.js'
import { checkedFetchResult } from './log-delivery.js'
import type { AnchorRotation } from './peer-anchor-rotation.js'
import type { CommitCursorStore } from './peer-commit-cursor.js'
import type { CommitLane } from './peer-commit-lane.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { PeerState, RecoveryCandidate } from './peer-state.js'
import type { RecoveryJournal } from './recovery-journal.js'
import {
  classifyRecordSuccessor,
  type RecordSuccessor,
  recoveryAdoptionFingerprint,
} from './recovery-journal.js'
import { publishDelegatedAttempt, RecoveryConsistencyError } from './recovery-publication.js'
import {
  type OpenRecoveryRecord,
  openRecoveryRecord as openRecord,
  RecoveryRecordError,
} from './recovery-record.js'

export type RecoveryRecordParams = {
  state: PeerState
  mux: HubMux
  owed: OwedIntent
  commitCursor: CommitCursorStore
  anchorRotation: AnchorRotation
  commitLane: CommitLane
  abandoned: Map<string, Uint8Array>
  appliedByEpoch: Map<number, AppliedCommit & { confirmationEpoch?: number }>
  reportedBlocks: Map<string, string | null>
  assertLive: () => void
  recoveryBlock: () => PeerState['recordBlock'] | PeerState['consistencyBlock']
  clearRecoveryRetry: () => void
  blockRecovery: (
    error: RecoveryConsistencyError | RecoveryRecordError,
    source?: 'record' | 'intent',
  ) => void
}

export type InstalledRecordParams = {
  port: GroupMLS
  record: OpenRecoveryRecord
  position?: LogPosition
}

export type SettlePendingAnchorParams = {
  port: GroupMLS
  recoveryJournal: RecoveryJournal
}

export type PendingAnchorOutcome = 'unrelated' | 'installed' | 'abandoned'

export type RecoveryRecord = {
  settlePendingAnchor: (params: SettlePendingAnchorParams) => Promise<PendingAnchorOutcome>
  isInstalled: (params: InstalledRecordParams) => Promise<boolean>
  finishInstalled: (params: InstalledRecordParams) => Promise<void>
  markRecoveryPublished: (
    candidate: RecoveryCandidate,
    recoveryJournal: RecoveryJournal,
  ) => Promise<void>
  recoveryPublish: (
    record: OpenRecoveryRecord,
    commits: string,
  ) => Promise<() => ReturnType<HubMux['publish']>>
  reconcileRecoveryRecord: (params: {
    port: GroupMLS
    commits: string
    recoveryJournal: RecoveryJournal
  }) => Promise<boolean>
  readCommitHead: (topicID: string) => Promise<LogPosition | null>
  lookupRecordSuccessor: (params: {
    record: OpenRecoveryRecord
    commits: string
  }) => Promise<RecordSuccessor>
}

export function createRecoveryRecord(params: RecoveryRecordParams): RecoveryRecord {
  const {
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
    recoveryBlock,
    clearRecoveryRetry,
    blockRecovery,
  } = params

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

  const recoveryPublish = async (record: OpenRecoveryRecord, commits: string) => {
    const { payload } = await commitLane.frameCommit({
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

  const positionOf = ({ record, position }: InstalledRecordParams): LogPosition | null =>
    position ?? (record.position == null ? null : asLogPosition(record.position))

  const isInstalled = async (params: InstalledRecordParams): Promise<boolean> => {
    const { port, record } = params
    const position = positionOf(params)
    if (position == null || record.fingerprint == null) return false
    const derived = await port.confirmationKey({
      position,
      commitDigest: toB64U(record.identity),
    })
    if (derived == null) return false
    try {
      return (
        derived.epoch === record.attempt.epoch &&
        equalBytes(recoveryAdoptionFingerprint(derived.key), record.fingerprint)
      )
    } finally {
      derived.key.fill(0)
    }
  }

  const finishInstalled = async (params: InstalledRecordParams): Promise<void> => {
    const { port, record } = params
    const position = positionOf(params)
    if (position == null)
      throw PeerErrors.create('RECOVERY_POSITION_MISSING', {
        message: 'An installed recovery requires a position',
      })
    const sourceEpoch = (await port.readCommitHeader(record.attempt.commit))?.epoch
    if (sourceEpoch != null) {
      appliedByEpoch.set(sourceEpoch, { sequenceID: position, digest: toB64U(record.identity) })
    }
    state.reconciledHead = position
    state.commitLogHead = position
    await anchorRotation.advanceHandle({
      port,
      ratchet: async () => {
        state.stranded = false
        state.commitsUnproven = false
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
    await commitCursor.saveCommitCursor(position)
  }

  const readRecord = async (
    recoveryJournal: RecoveryJournal,
  ): Promise<OpenRecoveryRecord | null> => {
    const stored = await recoveryJournal.get()
    if (stored == null) return null
    try {
      return openRecord(stored)
    } catch (error) {
      if (!(error instanceof RecoveryRecordError)) throw error
      return null
    }
  }

  const settlePendingAnchor = async ({
    port,
    recoveryJournal,
  }: SettlePendingAnchorParams): Promise<PendingAnchorOutcome> => {
    const pending = state.anchorPending
    if (pending == null) return 'unrelated'
    const record = await readRecord(recoveryJournal)
    assertLive()
    if (record?.position == null) return 'unrelated'
    const advance = toB64U(record.identity)
    const adopted = !record.abandoned && (await isInstalled({ port, record }))
    assertLive()
    if (adopted) {
      await anchorRotation.captureAnchor(advance)
      return 'installed'
    }
    if (pending.advance !== advance || (await port.readEpoch()) !== pending.epochBefore)
      return 'unrelated'
    assertLive()
    await anchorRotation.resolveRefused({ port, advance })
    if (record.abandoned || state.intentBlock != null) return 'abandoned'
    await owed.retainUnadoptedIntent(record, recoveryJournal)
    assertLive()
    await recoveryJournal.markAbandoned({
      publishID: record.publishID,
      position: record.position,
    })
    abandoned.set(record.position, record.identity)
    return 'abandoned'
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
        if (state.intentBlock != null || owed.isUncertain()) await owed.loadIntent()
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
    if (state.intentBlock != null) await owed.loadIntent()
    try {
      const identities = await recoveryJournal.abandoned()
      abandoned.clear()
      for (const identity of identities) {
        abandoned.set(identity.position, identity.identity)
      }
      await commitCursor.pruneAbandoned()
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
        await owed.retainUnadoptedIntent(record, recoveryJournal)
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
            await owed.retainUnadoptedIntent(record, recoveryJournal)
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
      if (successor.kind === 'trimmed' && record.position != null)
        successor = { kind: 'found', position: record.position }
      if (successor.kind === 'lost' || successor.kind === 'trimmed') {
        await owed.retainUnadoptedIntent(record, recoveryJournal)
        await recoveryJournal.clear(record.publishID)
        state.openRecoveryRecord = null
        state.unresolvedRecoveryPublication = false
        return false
      }
      if (successor.kind !== 'found') return false
      const position = asLogPosition(successor.position)
      const adopted = await isInstalled({ port, record, position })
      assertLive()
      if (!adopted) {
        await owed.retainUnadoptedIntent(record, recoveryJournal)
        await recoveryJournal.markAbandoned({ publishID: record.publishID, position })
        abandoned.set(position, record.identity)
        state.openRecoveryRecord = null
        state.unresolvedRecoveryPublication = false
        return false
      }
      state.openRecoveryRecord = null
      state.unresolvedRecoveryPublication = false
      await finishInstalled({ port, record, position })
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

  return {
    settlePendingAnchor,
    isInstalled,
    finishInstalled,
    markRecoveryPublished,
    recoveryPublish,
    reconcileRecoveryRecord,
    readCommitHead,
    lookupRecordSuccessor,
  }
}
