import type { GroupKey } from './control/types.js'
import type { PendingAppFrame } from './crypto.js'

export type SubmitContext = { startVersion(groupID: string): number }
export type SubmitHook = {
  validate?: (context: SubmitContext) => void
  close?: () => void
}

export type GroupTransaction = {
  providerID: string
  groupID: string | null
  /** Committed version captured synchronously under the root scope lock. */
  startWriteVersion(groupID: string): number
  /** The root validates every participant before running synchronous, non-vetoing closures. */
  onSubmit(hook: SubmitHook): void
  onCommit(fn: () => void): void
  onRollback(fn: () => void): void
}

export type HandlerCompletion<TTx extends GroupTransaction> = {
  key: GroupKey
  complete(ids: Array<string>): Promise<void>
  transact(
    ids: Array<string>,
    handle: (tx: TTx, records: Array<PendingAppFrame>) => Promise<void>,
  ): Promise<void>
}
