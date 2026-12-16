import type { GroupHandle, ResolveControllerChain } from '@kumiai/mls'

import type { GroupStateStore } from './group-state-store.js'

export type GroupStateScopes<TScope> = {
  base: TScope
  resolveControllerChain?(scope: TScope): ResolveControllerChain
  isTransactionBound(scope: TScope): boolean
  withTransaction<TResult>(scope: TScope, fn: (tx: TScope) => Promise<TResult>): Promise<TResult>
  onCommit(scope: TScope, fn: () => void): void
  onRollback(scope: TScope, fn: () => void): void
  store(scope: TScope): Promise<GroupStateStore>
}

export type GroupStateSaveInfo = {
  groupID: string
  epoch: number
  stateVersion: number
  epochAdvanced: boolean
  ledgerChanged: boolean
  handle?: GroupHandle
}

export type GroupStateSeedInfo = { groupID: string; handle: GroupHandle }
export type GroupStateSeededInfo = GroupStateSeedInfo & { previous: () => GroupHandle | null }
export type GroupStateDeleteInfo = { groupID: string; handle: GroupHandle }

export type GroupStateHooks<TScope> = {
  saveNeedsTransaction?(scope: TScope, info: GroupStateSaveInfo): boolean
  beforeSave?(tx: TScope, info: GroupStateSaveInfo): Promise<void>
  afterSave?(tx: TScope, info: GroupStateSaveInfo): Promise<void>
  beforeSeedSave?(tx: TScope, info: GroupStateSeedInfo): Promise<void>
  afterSeedSave?(tx: TScope, info: GroupStateSeededInfo): Promise<void>
  beforeDelete?(tx: TScope, info: GroupStateDeleteInfo): Promise<void>
}

export type GroupStatePrecondition<TScope> = (tx: TScope, next: GroupHandle) => Promise<boolean>
