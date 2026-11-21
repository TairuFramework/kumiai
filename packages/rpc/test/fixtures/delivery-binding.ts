import { createPendingDrainDouble } from '@kumiai/rpc-conformance'

import { createLocalDeliveryAdapter } from '../../src/local-delivery-adapter.js'
import type { OpenedDeliveryBinding } from '../../src/opened-delivery.js'
import { createDeliveryExecutor, createFinishChanges } from '../../src/record-delivery-executor.js'
import { createRecordDeliveryOwner } from '../../src/record-delivery-owner.js'

export function createDeliveryBinding(params: OpenedDeliveryBinding): OpenedDeliveryBinding {
  const key = Object.freeze({ ...params.key })
  const owner = createRecordDeliveryOwner(key)
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { ...createPendingDrainDouble(), list: params.list, complete: params.complete },
    completion: {
      key,
      complete: async (ids) => {
        for (const id of ids) await params.complete(id)
      },
      transact: async () => {
        throw new Error('Fixture has no transaction provider')
      },
    },
    deliver: async () => {
      throw new Error('Fixture has no delivery dispatcher')
    },
    finish: async (debt) => {
      if ((await params.list()).some((record) => record.frame.id === debt.id))
        throw new Error('Fixture record remains pending')
      if (debt.coverage.length > 0) throw new Error('Fixture has no coverage provider')
      return { kind: 'settled' }
    },
    finishChanges: createFinishChanges(1),
    writeVersion: () => 0,
    failureSignal: params.failureSignal,
  })
  const executor = createDeliveryExecutor({
    owner,
    adapter,
    now: Date.now,
    retry: {
      dispatchInitialMs: 100,
      dispatchMaxMs: 15_000,
      finishInitialMs: 100,
      finishMaxMs: 15_000,
    },
  })
  return Object.freeze({
    ...params,
    key,
    generation: 1,
    delivery: Object.freeze({ owner, executor }),
    claim(record, work) {
      if (record.frame.groupID !== key.groupID || record.frame.incarnation !== key.incarnation)
        throw new TypeError('Delivery key mismatch')
      return adapter.claim(record.frame.protocol, () => params.claim(record, work))
    },
  })
}
