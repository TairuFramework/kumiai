import type { DeviceStorage } from '../../src/storage.js'

export type CommitFault = 'rolled back' | 'applied'

export type UnconfirmedStorage<TScope> = {
  storage: DeviceStorage<TScope>
  faultReached(): boolean
  failCommit(fault: CommitFault, error: Error): void
}

export function createUnconfirmedStorage<TScope>(
  base: DeviceStorage<TScope>,
): UnconfirmedStorage<TScope> {
  let next: { fault: CommitFault; error: Error } | undefined
  let reached = false
  const unreported = new Set<TScope>()
  return {
    faultReached: () => reached,
    failCommit: (fault, error) => {
      next = { fault, error }
      reached = false
    },
    storage: {
      ...base,
      onCommit: (tx, callback) =>
        base.onCommit(tx, () => {
          if (!unreported.has(tx)) callback()
        }),
      onRollback: (tx, callback) => {
        base.onRollback(tx, callback)
        base.onCommit(tx, () => {
          if (unreported.has(tx)) callback()
        })
      },
      withTransaction: async (scope, fn) => {
        if (base.isTransactionBound(scope)) return base.withTransaction(scope, fn)
        let failure: Error | undefined
        const result = await base.withTransaction(scope, async (tx) => {
          const value = await fn(tx)
          const current = next
          next = undefined
          if (current != null) reached = true
          if (current?.fault === 'rolled back') throw current.error
          if (current != null) {
            unreported.add(tx)
            failure = current.error
          }
          return value
        })
        if (failure != null) throw failure
        return result
      },
    },
  }
}
