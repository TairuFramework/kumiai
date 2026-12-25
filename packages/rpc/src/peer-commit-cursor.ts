import type { CommitCursor } from './app-outbox.js'
import { asLogPosition, type LogPosition } from './cursor.js'
import type { PeerState } from './peer-state.js'
import type { GroupPeerMLSParams } from './peer-types.js'

export type CommitCursorHost =
  | Pick<GroupPeerMLSParams, 'mls' | 'appOutbox' | 'journal' | 'recoveryJournal'>
  | { mls?: undefined; appOutbox?: undefined; journal?: undefined; recoveryJournal?: undefined }

export type CommitCursorParams = {
  state: PeerState
  host: CommitCursorHost
  logSource: string
  abandoned: Map<string, Uint8Array>
}

export type CommitCursorStore = {
  readPosition: () => string | null
  qualifyCommitCursor: () => Promise<void>
  persistStrand: (position?: LogPosition) => Promise<void>
  pruneAbandoned: () => Promise<void>
  saveCommitCursor: (position: LogPosition, advanceStrand?: boolean) => Promise<void>
}

export function createCommitCursor(params: CommitCursorParams): CommitCursorStore {
  const { state, host, logSource, abandoned } = params
  const { mls, recoveryJournal } = host
  let durableCursor: CommitCursor | null = null
  const findInstalledPosition = async (
    cursor: CommitCursor,
    epoch: number,
  ): Promise<string | undefined> => {
    if (epoch !== cursor.epoch + 1) return
    const pending = state.anchorPending
    if (
      pending?.epochBefore === cursor.epoch &&
      pending.epochAfter === epoch &&
      pending.cursor?.from === cursor.position
    )
      return pending.cursor.to
    const entry = await host.journal?.get()
    if (entry?.epoch === cursor.epoch && entry.expectedHead === cursor.position)
      return entry.acceptedAs
  }
  let cursorQualification: 'unqualified' | 'pending-rejection-write' | 'qualified' = 'unqualified'
  const qualifyCommitCursor = async (): Promise<void> => {
    if (mls == null || host.appOutbox == null) {
      cursorQualification = 'qualified'
      return
    }
    if (cursorQualification === 'unqualified') {
      let cursor = await host.appOutbox.getCommitCursor()
      const epoch = await mls.readEpoch()
      if (
        cursor != null &&
        cursor.source === logSource &&
        cursor.authority == null &&
        cursor.stranded !== true
      ) {
        const position = await findInstalledPosition(cursor, epoch)
        if (position != null) {
          cursor = { ...cursor, position, epoch }
          await host.appOutbox.putCommitCursor(cursor)
        }
      }
      if (cursor?.unproven === true) state.commitsUnproven = true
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
      await host.appOutbox.putCommitCursor(durableCursor)
      cursorQualification = 'qualified'
    }
  }
  const persistStrand = async (position?: LogPosition): Promise<void> => {
    if (mls == null || host.appOutbox == null) return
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
    await host.appOutbox.putCommitCursor(cursor)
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
    else if (host.appOutbox != null) {
      const cursor: CommitCursor = {
        source: logSource,
        position,
        epoch: await mls.readEpoch(),
        ...(state.commitsUnproven ? { unproven: true } : {}),
      }
      await host.appOutbox.putCommitCursor(cursor)
      durableCursor = cursor
      cursorQualification = 'qualified'
    }
    await pruneAbandoned()
    state.reconciledHead = position
  }

  return {
    readPosition: () => durableCursor?.position ?? null,
    qualifyCommitCursor,
    persistStrand,
    pruneAbandoned,
    saveCommitCursor,
  }
}
