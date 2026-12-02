import {
  type ConformanceGroupStateStore,
  createMemoryGroupStateStore,
  testGroupStateStoreConformance,
} from '@kumiai/rpc-conformance'
import { expectTypeOf, test } from 'vitest'

import type { GroupStateStore } from '../src/index.js'

testGroupStateStoreConformance({
  label: 'memory double',
  createStore: createMemoryGroupStateStore,
})

test('the conformance shape and the port accept each other', () => {
  expectTypeOf<GroupStateStore>().toExtend<ConformanceGroupStateStore>()
  expectTypeOf<ConformanceGroupStateStore>().toExtend<GroupStateStore>()
})
