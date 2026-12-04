import type { GroupAnchor } from './anchor.js'
import type { VerifiedLedgerEntry } from './ledger.js'

export type LedgerReducerVerifyAuthorityParams<TValue, TState> = {
  verified: VerifiedLedgerEntry<TValue>
  stateSoFar: TState
}

export type LedgerReducerApplyParams<TValue, TState> = {
  verified: VerifiedLedgerEntry<TValue>
  stateSoFar: TState
}

export type LedgerReducer<TValue, TState> = {
  type: string
  seed(anchor: GroupAnchor): TState
  verifyAuthority(params: LedgerReducerVerifyAuthorityParams<TValue, TState>): boolean
  apply(params: LedgerReducerApplyParams<TValue, TState>): TState
}

export type FoldInput<TValue = unknown> = {
  verified: VerifiedLedgerEntry<TValue>
  entryID: string
}

export type FoldDrop = {
  entryID: string
  type: string
  reason: string
}

export type FoldLedgerParams<TValue, TState> = {
  entries: Array<FoldInput<TValue>>
  anchor: GroupAnchor
  reducer: LedgerReducer<TValue, TState>
  onDrop?: (drop: FoldDrop) => void
}

export function foldLedger<TValue, TState>({
  entries,
  anchor,
  reducer,
  onDrop,
}: FoldLedgerParams<TValue, TState>): TState {
  let state = reducer.seed(anchor)
  for (const { verified, entryID } of entries) {
    const { entry } = verified
    if (entry.type !== reducer.type) {
      onDrop?.({
        entryID,
        type: entry.type,
        reason: `unrelated type '${entry.type}' for reducer '${reducer.type}'`,
      })
      continue
    }
    if (!reducer.verifyAuthority({ verified, stateSoFar: state })) {
      onDrop?.({ entryID, type: entry.type, reason: `issuer '${verified.issuer}' not authorized` })
      continue
    }
    state = reducer.apply({ verified, stateSoFar: state })
  }
  return state
}
