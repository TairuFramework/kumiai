import type { DeviceStorage } from '@kumiai/device'
import { defineErrors } from '@sozai/error'

export const FaultyStorageErrors = defineErrors('ST', {
  CONNECTION_DOWN: 'unavailable',
  WRITE_INTERRUPTED: 'outcomeUnknown',
})

export type StorageFault =
  'not sent' | 'not applied' | 'applied' | 'applied without a commit callback'

export type FaultyStorage<TScope> = {
  storage: DeviceStorage<TScope>
  failWrite(position: number, fault: StorageFault): void
  failRead(position: number): void
  failed(): boolean
}

const READS =
  /^(get|getIntent|getAddress|getServerDID|getLocal|getCommitCursor|list|listDetached|listGroupIDs|listAnnouncements|load|find|abandoned|storeID|fetchTopic)$/

export function createFaultyStorage<TScope>(base: DeviceStorage<TScope>): FaultyStorage<TScope> {
  let remaining = 0
  let fault: StorageFault = 'not sent'
  let failed = false
  let reads = 0
  const unreported = new Set<TScope>()
  const take = (): StorageFault | undefined => {
    if (remaining === 0 || --remaining > 0) return
    failed = true
    return fault
  }
  const readFails = (): boolean => {
    if (reads === 0 || --reads > 0) return false
    failed = true
    return true
  }
  const failure = (current: StorageFault): Error =>
    FaultyStorageErrors.create(current === 'not sent' ? 'CONNECTION_DOWN' : 'WRITE_INTERRUPTED')
  const wrap = <TPort extends object>(scope: TScope, port: TPort): TPort =>
    new Proxy(port, {
      get: (target, key, receiver) => {
        const value: unknown = Reflect.get(target, key, receiver)
        if (typeof value === 'object' && value != null) return wrap(scope, value)
        if (typeof value !== 'function') return value
        return async (...args: Array<unknown>) => {
          const read = READS.test(String(key))
          if (read && readFails()) throw failure('not sent')
          const current = read || base.isTransactionBound(scope) ? undefined : take()
          if (current === 'not sent' || current === 'not applied') throw failure(current)
          const result: unknown = await Reflect.apply(value, target, args)
          if (current != null) throw failure(current)
          return result
        }
      },
    })
  const storage: DeviceStorage<TScope> = {
    ...base,
    store: async (scope) => wrap(scope, await base.store(scope)),
    device: async (scope) => wrap(scope, await base.device(scope)),
    group: async (scope, groupID) => wrap(scope, await base.group(scope, groupID)),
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
      let current: StorageFault | undefined
      const result = await base.withTransaction(scope, async (tx) => {
        const value = await fn(tx)
        current = take()
        if (current === 'not sent' || current === 'not applied') throw failure(current)
        if (current === 'applied without a commit callback') unreported.add(tx)
        return value
      })
      if (current != null) throw failure(current)
      return result
    },
  }
  return {
    storage,
    failWrite: (position, next) => {
      remaining = position
      fault = next
      failed = false
    },
    failRead: (position) => {
      reads = position
      failed = false
    },
    failed: () => failed,
  }
}
