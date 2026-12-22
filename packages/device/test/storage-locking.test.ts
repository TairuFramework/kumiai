import {
  type ConformanceDeviceStorage,
  testDeviceStorageConformance,
} from '@kumiai/device-conformance'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'

type Storage<TScope> = ConformanceDeviceStorage<TScope>

function lockGroupRecords<TScope>(storage: Storage<TScope>): Storage<TScope> {
  const locks = new Map<string, { owner: TScope; released: Promise<void> }>()
  const lock = async (tx: TScope, groupID: string): Promise<void> => {
    for (;;) {
      const held = locks.get(groupID)
      if (held?.owner === tx) return
      if (held == null) break
      await held.released
    }
    const released = Promise.withResolvers<void>()
    const release = () => {
      locks.delete(groupID)
      released.resolve()
    }
    locks.set(groupID, { owner: tx, released: released.promise })
    storage.onCommit(tx, release)
    storage.onRollback(tx, release)
  }
  return {
    ...storage,
    device: async (scope) => {
      const store = await storage.device(scope)
      if (!storage.isTransactionBound(scope)) return store
      return {
        ...store,
        groups: {
          ...store.groups,
          replace: async (record) => {
            await lock(scope, record.groupID)
            return await store.groups.replace(record)
          },
        },
      }
    },
  }
}

testDeviceStorageConformance({
  label: 'memory device with row locks',
  createWorld: async () => {
    const world = createMemoryDeviceWorld()
    const storage = lockGroupRecords(await world.open())
    return { open: async () => storage }
  },
  concurrentTransactions: true,
  concurrentBaseReads: true,
})
