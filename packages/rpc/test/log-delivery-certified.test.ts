import { encodeEventFrame } from '@kumiai/broadcast'
import { afterEach, expect, test, vi } from 'vitest'

import { createAppOutboxAcceptance } from '../src/app-outbox.js'
import { createLogDeliveryWithInventory } from '../src/log-delivery.js'
import { createMemoryAppOutbox } from './fixtures/outbox.js'
import { createWorkerPublication } from './fixtures/worker-publication.js'

afterEach(() => vi.useRealTimers())

async function fixture(frozen: boolean, failure: 'certificate' | 'removal' = 'certificate') {
  vi.useFakeTimers()
  let held = false
  let failed = false
  const store = createMemoryAppOutbox()
  const queue = createAppOutboxAcceptance({
    outbox: store,
    limit: 4,
    admission: () => ({ admissible: true, epoch: 1 }),
  })
  await queue.accept({
    protocol: 'chat',
    prc: 'chat/posted',
    data: encodeEventFrame({ prc: 'chat/posted', data: { text: 'certified' } }),
  })
  const floor = { epoch: 1, position: null, covered: true }
  const remove = vi.fn(async (...args: Parameters<typeof store.remove>) => {
    if (failure === 'removal' && !failed) {
      held = true
      failed = true
      throw new Error('Removal failed after certification')
    }
    await store.remove(...args)
  })
  const publish = vi.fn(async () => ({ sequenceID: '000000000001' }))
  const state = createLogDeliveryWithInventory({
    ...{ suspendControl: frozen },
    queue,
    ready: async () => {},
    floor: () => floor,
    held: () => held,
    probe: async () => ({ messages: [], head: null, oldest: null, gap: false }),
    pull: async () => {},
    heal: async () => {},
    ...createWorkerPublication({
      outbox: store,
      floor: () => floor,
      put: store.put,
      seal: async () => ({ topicID: 'app', payload: new Uint8Array([1]), floor }),
    }),
    loadSettlement: store.loadSettlement,
    recordSettlement: async (...args) => {
      const result = await store.recordSettlement(...args)
      if (failure === 'certificate' && !failed) {
        held = true
        failed = true
        throw new Error('Certificate committed before the caller saw completion')
      }
      return result
    },
    publish,
    remove,
    clear: store.clear,
    cleared: vi.fn(),
    deliveredWindowMs: 60000,
    deliveredLimit: 4,
  })
  const close = async () => {
    state.delivery.close()
    await state.delivery.drained()
    queue.close()
  }
  state.delivery.trigger()
  await vi.advanceTimersByTimeAsync(0)
  expect(await store.loadSettlement(0)).not.toBeNull()
  expect(state.inventory()).toEqual({
    prepared: [0],
    publications: [0],
    proven: failure === 'removal' ? [0] : [],
    delivered: 0,
  })
  return { ...state, store, queue, remove, publish, close }
}

test('normal source leaves crash-certified rows to the existing finalizer', async () => {
  const s = await fixture(false)
  try {
    await vi.advanceTimersToNextTimerAsync()
    expect(s.remove).toHaveBeenCalledTimes(0)
    expect(await s.store.list()).toHaveLength(1)
    expect(s.queue.entries()).toHaveLength(1)
    expect(s.publish).toHaveBeenCalledTimes(1)
  } finally {
    await s.close()
  }
})

test.each(['certificate', 'removal'] as const)(
  'frozen source removes the certified row and clears every publication map after %s failure',
  async (failure) => {
    const s = await fixture(true, failure)
    try {
      await vi.advanceTimersToNextTimerAsync()
      expect(await s.store.list()).toEqual([])
      expect(s.queue.entries()).toEqual([])
      expect(s.inventory()).toEqual({ prepared: [], publications: [], proven: [], delivered: 1 })
      expect(s.publish).toHaveBeenCalledTimes(1)
    } finally {
      await s.close()
    }
  },
)
