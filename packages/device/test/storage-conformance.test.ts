import { testDeviceStorageConformance } from '@kumiai/device-conformance'
import { createMemoryDeviceWorld } from '@kumiai/device-testing'

testDeviceStorageConformance({
  label: 'memory device',
  createWorld: async () => createMemoryDeviceWorld(),
  concurrentBaseReads: true,
  concurrentTransactions: true,
})
