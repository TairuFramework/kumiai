import {
  testDeliveryAdapterConformance,
  testDeliveryBindingConformance,
  testDeliveryExecutorConformance,
  testDeliveryOwnerConformance,
  testEmptyDeliveryConformance,
} from '@kumiai/rpc-conformance'

import { createDeliveryConformanceFixture } from './fixtures/delivery-conformance.js'
import {
  createDurableAppLaneDeliveryFixture,
  createEmptyDeliveryFixture,
} from './fixtures/delivery-empty.js'

for (const mode of ['portable', 'binding', 'adapter-double'] as const) {
  const params = { label: mode, create: () => createDeliveryConformanceFixture(mode) }
  testDeliveryOwnerConformance(params)
  testDeliveryExecutorConformance(params)
  testDeliveryAdapterConformance(params)
  if (mode === 'binding') testDeliveryBindingConformance(params)
}

testEmptyDeliveryConformance({ label: 'app-lane fallback', create: createEmptyDeliveryFixture })

testDeliveryAdapterConformance({
  label: 'durable app-lane',
  create: createDurableAppLaneDeliveryFixture,
})
