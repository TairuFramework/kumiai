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
  const rows = new Map([[record.frame.id, record]])
  const stop = new AbortController()
  const binding = createDeliveryBinding({
    key,
    failureSignal: stop.signal,
    list: async () => [...rows.values()],
    complete: async (id) => {
      rows.delete(id)
    },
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

test('the binding double publishes canonical completion and invokes it once for a source', async () => {
  const key = { groupID: 'fixture', incarnation: 1 }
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
  const rows = new Map([['one', record]])
  const complete = vi.fn(async (id: string) => {
    rows.delete(id)
  })
  const stop = new AbortController()
  const binding = createDeliveryBinding({
    key,
    failureSignal: stop.signal,
    list: async () => [...rows.values()],
    complete,
    claim: async (_record, work) => {
      await work()
      return true
    },
    attach: () => () => {},
  })
  expect(
    binding.completion,
    'a bound consumer captures its generation canonical completion',
  ).toBeDefined()
  if (!binding.completion || !binding.delivery) throw new Error('Missing canonical binding')
  const { openedDeliveryContext } = await import('./fixtures/opened-delivery.js')
  const deliver = vi.fn(async () => {})
  const acknowledged = vi.fn(async () => {})
  const detach = binding.attach(openedDeliveryContext, {
    prepare: async () => ({ remaining: rows.size }),
    handoff: async () => {},
    deliver,
    completed: acknowledged,
  })
  try {
    binding.delivery.owner.register(record)
    binding.delivery.executor.request('chat', () => [{ id: 'one', eligible: () => true }])
    await vi.waitFor(() => expect(binding.delivery?.owner.isSettled('one')).toBe(true))
    expect(deliver).toHaveBeenCalledOnce()
    expect(complete).toHaveBeenCalledExactlyOnceWith('one')
    expect(acknowledged).toHaveBeenCalledExactlyOnceWith('one')
  } finally {
    detach()
    stop.abort()
  }
})

test('the binding double refuses unsupported live coverage before a canonical write', async () => {
  const key = { groupID: 'fixture', incarnation: 1 }
  const complete = vi.fn(async () => {})
  const binding = createDeliveryBinding({
    key,
    list: async () => [],
    complete,
    claim: async (_record, work) => {
      await work()
      return true
    },
    attach: () => () => {},
  })
  expect(binding.completion).toBeDefined()
  if (!binding.completion) throw new Error('Missing canonical binding')
  const { openedDeliveryContext } = await import('./fixtures/opened-delivery.js')
  const detach = binding.attach(openedDeliveryContext, {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    deliver: async () => {},
    completed: async () => {},
    coverage: {
      capture: () => [
        { key, topicID: 'chat', generation: 1, previous: null, through: '001', prefix: [] },
      ],
      current: () => true,
      committed: () => {},
    },
  })
  try {
    await expect(binding.completion.complete(['one'])).rejects.toThrow(
      'Fixture has no coverage provider',
    )
    expect(complete).not.toHaveBeenCalled()
  } finally {
    detach()
  }
})
