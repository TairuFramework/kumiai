import {
  deliveryDebt,
  testDeliveryAdapterConformance,
  testDeliveryBindingConformance,
  testDeliveryExecutorConformance,
  testDeliveryOwnerConformance,
  testEmptyDeliveryConformance,
} from '@kumiai/rpc-conformance'
import { expect, test } from 'vitest'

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

testDeliveryAdapterConformance({
  label: 'durable app-lane with claimOpened',
  create: () => createEmptyDeliveryFixture(true, true),
})

test('durable app-lane draining N records uses at most linear pending lists', async () => {
  const f = await createEmptyDeliveryFixture(true)
  try {
    const debts = Array.from({ length: 24 }, (_, i) => deliveryDebt(f.key, `record-${i}`))
    await f.plant(debts.map((debt) => debt.record))
    // Post-dispatch reconciliation supplies absence; finishing must not add a full scan.
    for (const debt of debts) {
      await f.adapter.deliver(debt.record)
      await f.adapter.snapshot(
        'chat',
        debts.map((item) => item.id),
        f.owner.version(),
      )
      expect(await f.adapter.finish(debt)).toEqual({ kind: 'settled' })
    }
    expect(f.listCalls()).toBeLessThanOrEqual(debts.length)
  } finally {
    await f.close()
  }
})
