import type { AppLane } from './app-lane.js'
import type { LaneResult } from './commit.js'
import type { GroupMLS } from './crypto.js'
import { PeerErrors } from './error-registry.js'
import { LogClosedError } from './errors.js'
import { type CommitLane, lostCommitOf } from './peer-commit-lane.js'
import type { PeerLane } from './peer-lane.js'
import type { LedgerBootstrap } from './peer-ledger-bootstrap.js'
import type { OwedIntent } from './peer-owed-intent.js'
import type { RecoveryRecord } from './peer-recovery-record.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerLeaveLogParams } from './peer-types.js'
import type { RecoveryJournal } from './recovery-journal.js'
import { openRecoveryRecord as openRecord } from './recovery-record.js'

export type LogClosureParams = {
  state: PeerState
  isLogClosed: (() => boolean) | undefined
}

export type LogClosure = {
  isClosed: () => boolean
  assertOpen: () => void
}

export function createLogClosure(params: LogClosureParams): LogClosure {
  const { state, isLogClosed } = params
  let closed = false
  const isClosed = (): boolean => {
    if (!closed && !state.disposed && isLogClosed?.() === true) closed = true
    return closed
  }
  return {
    isClosed,
    assertOpen: () => {
      if (!state.disposed && isClosed()) throw new LogClosedError('The log of this peer is closed')
    },
  }
}

export type ClosedLogHost =
  | { mls: GroupMLS; recoveryJournal: RecoveryJournal }
  | { mls?: undefined; recoveryJournal?: undefined }

export type ClosedLogParams = {
  state: PeerState
  host: ClosedLogHost
  isLogClosed: () => boolean
  lane: PeerLane
  appLane: AppLane
  commitLane: CommitLane
  owed: OwedIntent
  recoveryRecord: RecoveryRecord
  ledgerBootstrap: LedgerBootstrap
  ready: () => Promise<void>
  rebuildEpoch: () => Promise<void>
  assertLive: () => void
  stopLogUse: () => void
}

export type ClosedLog = {
  notice: () => void
  settle: () => Promise<void>
  leaveLog: (params: GroupPeerLeaveLogParams) => Promise<LaneResult>
}

export function createClosedLog(params: ClosedLogParams): ClosedLog {
  const {
    state,
    isLogClosed,
    lane,
    appLane,
    commitLane,
    owed,
    recoveryRecord,
    ledgerBootstrap,
    ready,
    rebuildEpoch,
    assertLive,
    stopLogUse,
  } = params
  const { mls, recoveryJournal } = params.host
  let noticed = false

  const notice = (): void => {
    if (noticed || state.disposed || !isLogClosed()) return
    noticed = true
    stopLogUse()
  }

  const settleJournal = async (port: GroupMLS): Promise<void> => {
    const entry = await commitLane.journal?.get()
    assertLive()
    if (entry == null) return
    const installed = entry.acceptedAs != null && (await port.readEpoch()) > entry.epoch
    assertLive()
    if (!installed) state.lostCommit = lostCommitOf(entry)
    await commitLane.journal?.clear({
      publishID: entry.publishID,
      outcome: installed ? 'installed' : 'lost',
    })
    assertLive()
  }

  const settle = async (): Promise<void> => {
    if (mls == null) return
    await settleJournal(mls)
    const stored = await recoveryJournal.get()
    assertLive()
    const record = stored == null ? null : openRecord(stored)
    const cleared = record != null && record.publishID === state.pendingRecoveryClear
    const installState =
      record == null || cleared || record.abandoned
        ? null
        : await recoveryRecord.installState({ port: mls, record })
    if (installState?.kind === 'current') installState.exported.secret.fill(0)
    const unfinished =
      record != null &&
      !cleared &&
      !record.abandoned &&
      installState != null &&
      installState.kind !== 'absent'
    const complete = await mls.isLedgerComplete()
    assertLive()
    await owed.settleClosed({
      port: mls,
      unadopted: record == null || cleared || unfinished ? null : record.publishID,
      keepBootstrap: complete,
    })
    if (record != null) {
      if (unfinished) {
        await recoveryRecord.finishInstalled({ port: mls, record })
        await rebuildEpoch()
        assertLive()
        state.pendingRecoveryClear = record.publishID
      }
      await recoveryJournal.clear(record.publishID)
      assertLive()
    }
    state.pendingRecovery?.discard()
    state.pendingRecovery = null
    state.openRecoveryRecord = null
    state.pendingRecoveryClear = null
    state.unresolvedRecoveryPublication = false
    state.recordBlock = null
    state.consistencyBlock = null
    if (complete) await ledgerBootstrap.finishBootstrap(mls)
    if ((await commitLane.journal?.get()) != null || (await recoveryJournal.get()) != null)
      throw PeerErrors.create('CLOSED_LOG_UNSETTLED', {
        message: 'The closed log still has an open journal entry',
      })
    assertLive()
  }

  const leaveLog = async ({ read }: GroupPeerLeaveLogParams): Promise<LaneResult> => {
    await ready()
    assertLive()
    if (!isLogClosed())
      throw PeerErrors.create('LOG_NOT_CLOSED', {
        message: 'leaveLog: the log of this peer is not closed',
      })
    notice()
    return lane.runSerial(async () => {
      assertLive()
      await commitLane.settleLogSubmissions()
      assertLive()
      await settle()
      if (read) await appLane.deliver()
      assertLive()
      return commitLane.takeLost()
    })
  }

  return { notice, settle, leaveLog }
}
