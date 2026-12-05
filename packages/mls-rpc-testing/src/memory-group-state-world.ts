import type { ConformanceGroupStateScopes } from '@kumiai/rpc-conformance'

import {
  cellsStore,
  createGroupStateCells,
  createGroupStateWriter,
  type GroupStateWriter,
  settleGroupStateWriter,
} from './memory-group-state-cells.js'
import type { MemoryGroupStateStore } from './memory-group-state-store.js'

export { MemoryLockTimeoutError } from './memory-group-state-cells.js'

export type MemoryScope = { kind: 'base' } | { kind: 'transaction'; id: number }
export type MemoryGroupStateWorld = {
  scopes: ConformanceGroupStateScopes<MemoryScope, MemoryGroupStateStore>
}
export type MemoryGroupStateWorldParams = { lockTimeoutMs?: number }

type Transaction = {
  writer: GroupStateWriter
  commits: Array<() => void>
  rollbacks: Array<() => void>
}

export function createMemoryGroupStateWorld(
  params?: MemoryGroupStateWorldParams,
): MemoryGroupStateWorld {
  const cells = createGroupStateCells(params?.lockTimeoutMs)
  const base: MemoryScope = { kind: 'base' }
  const baseWriter = createGroupStateWriter('base')
  const transactions = new Map<MemoryScope, Transaction>()
  let id = 0
  const transaction = (scope: MemoryScope): Transaction => {
    const tx = transactions.get(scope)
    if (tx == null || !tx.writer.active) throw new Error('Invalid or settled transaction scope')
    return tx
  }
  const run = (callbacks: Array<() => void>) => {
    for (const callback of callbacks) {
      try {
        callback()
      } catch {}
    }
  }
  const scopes: ConformanceGroupStateScopes<MemoryScope, MemoryGroupStateStore> = {
    base,
    isTransactionBound: (scope) => scope !== base,
    onCommit: (scope, fn) => {
      if (scope === base) fn()
      else transaction(scope).commits.push(fn)
    },
    onRollback: (scope, fn) => {
      if (scope !== base) transaction(scope).rollbacks.push(fn)
    },
    store: async (scope) => {
      return cellsStore({ cells, writer: scope === base ? baseWriter : transaction(scope).writer })
    },
    withTransaction: async (scope, fn) => {
      if (scope !== base) {
        transaction(scope)
        return fn(scope)
      }
      const txScope: MemoryScope = { kind: 'transaction', id: ++id }
      const tx: Transaction = {
        writer: createGroupStateWriter('transaction'),
        commits: [],
        rollbacks: [],
      }
      transactions.set(txScope, tx)
      try {
        const result = await fn(txScope)
        settleGroupStateWriter({ cells, writer: tx.writer, commit: true })
        run(tx.commits)
        return result
      } catch (error) {
        settleGroupStateWriter({ cells, writer: tx.writer, commit: false })
        run(tx.rollbacks)
        throw error
      } finally {
        transactions.delete(txScope)
      }
    },
  }
  return { scopes }
}
