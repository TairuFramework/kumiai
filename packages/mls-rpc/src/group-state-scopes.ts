import type { GroupStateStore } from './group-state-store.js'

export type GroupStateScopes<TScope> = {
  base: TScope
  isTransactionBound(scope: TScope): boolean
  withTransaction<TResult>(scope: TScope, fn: (tx: TScope) => Promise<TResult>): Promise<TResult>
  onCommit(scope: TScope, fn: () => void): void
  onRollback(scope: TScope, fn: () => void): void
  store(scope: TScope): Promise<GroupStateStore>
}
