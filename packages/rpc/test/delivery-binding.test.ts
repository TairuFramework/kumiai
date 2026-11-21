import { expect, test, vi } from 'vitest'

import type { PendingAppFrame } from '../src/crypto.js'
import { createDeliveryBinding } from './fixtures/delivery-binding.js'

test('the local binding double retains finishing while its row is still pending', async () => {
  const key = { groupID: 'fixture-group', incarnation: 1 }
  const record: PendingAppFrame = {
    frame: {
      ...key,
      id: 'one',
      position: '001',
      topicID: 'chat',
      protocol: 'chat',
      segment: 1,
      procedure: 'posted',
    },
    payload: new Uint8Array([1]),
    epoch: 1,
    senderDID: 'sender',
    idempotencyKey: 'one',
  }
  const stop = new AbortController()
  const binding = createDeliveryBinding({
    key,
    failureSignal: stop.signal,
    list: async () => [record],
    complete: async () => {},
    claim: async (_record, work) => {
      await work()
      return true
    },
    attach: () => () => {},
  })
  const delivery = binding.delivery
  if (!delivery) throw new Error('Missing local delivery service')
  delivery.owner.register(record)
  delivery.owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [
    { key, id: 'one', topicID: 'chat', record, coverage: [], sourceGeneration: null },
  ])
  delivery.executor.request('chat', () => [])
  try {
    await vi.waitFor(() =>
      expect(delivery.owner.status('one')?.lifecycle).toMatchObject({
        kind: 'active',
        phase: 'finishing',
        failure: { error: expect.objectContaining({ message: 'Fixture record remains pending' }) },
      }),
    )
  } finally {
    stop.abort(new Error('test complete'))
  }
})
