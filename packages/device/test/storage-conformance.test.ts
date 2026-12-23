import { testDeviceStorageConformance } from '@kumiai/device-conformance'
import { createCrashingStorage, createMemoryDeviceWorld } from '@kumiai/device-testing'

testDeviceStorageConformance({
  label: 'memory device',
  createWorld: async () => createMemoryDeviceWorld(),
  concurrentBaseReads: true,
  concurrentTransactions: true,
})

testDeviceStorageConformance({
  label: 'crashing memory device without a crash armed',
  createWorld: async () => {
    const world = createMemoryDeviceWorld()
    return { open: async () => createCrashingStorage(await world.open()).storage }
  },
  concurrentBaseReads: true,
  concurrentTransactions: true,
})
