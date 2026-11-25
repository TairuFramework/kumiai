import type { DeliveryAdapterFixture } from '@kumiai/rpc-conformance'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { createKeyedQueue } from '@sozai/async'
import { vi } from 'vitest'

import type { PendingAppFrame } from '../../src/crypto.js'
import type { GroupTransaction, HandlerCompletion } from '../../src/handler-completion.js'
import * as local from '../../src/local-delivery-adapter.js'
import * as execution from '../../src/record-delivery-executor.js'
import {
  createDeliveryExecutor,
  createFinishChanges,
  DeliveryAttemptStopped,
} from '../../src/record-delivery-executor.js'
import { createRecordDeliveryOwner } from '../../src/record-delivery-owner.js'
import { createDeliveryAdapterDouble } from './delivery-adapter.js'
import { createDeliveryBinding } from './delivery-binding.js'
import { openedDeliveryContext } from './opened-delivery.js'

export async function createDeliveryConformanceFixture(
  mode: 'portable' | 'binding' | 'adapter-double',
): Promise<DeliveryAdapterFixture> {
  const key = { groupID: 'delivery-contract', incarnation: 1 }
  const rows = new Map<string, PendingAppFrame>()
  const completed = new Set<string>()
  const failure = new AbortController()
  let changes = createFinishChanges(1)
  let handler = async (_record: PendingAppFrame) => {}
  const complete = async (id: string) => {
    rows.delete(id)
    completed.add(id)
  }
  const completion: HandlerCompletion<GroupTransaction> = {
    key,
    complete: async (ids) => {
      for (const id of ids) await complete(id)
    },
    transact: async () => {
      throw new Error('No transaction provider')
    },
  }
  const queue = createKeyedQueue<string>()
  let eligible = (_id: string) => true
  let attached = true
  let active = 0
  const drains = new Set<() => void>()
  const invoke = async (record: PendingAppFrame) => {
    if (!attached) throw new Error('Detached')
    active++
    try {
      await handler(record)
    } finally {
      active--
      if (active === 0) for (const done of drains) done()
    }
  }
  let adapter: ReturnType<typeof local.createLocalDeliveryAdapter>
  let owner = createRecordDeliveryOwner(key)
  let executor: ReturnType<typeof createDeliveryExecutor>
  let claim: DeliveryAdapterFixture['binding']['claim']
  let detach: () => Promise<void>
  if (mode === 'binding') {
    const capture = vi.spyOn(local, 'createLocalDeliveryAdapter')
    const watch = vi.spyOn(execution, 'createFinishChanges')
    const binding = createDeliveryBinding({
      key,
      failureSignal: failure.signal,
      list: async () => [...rows.values()],
      complete,
      completion,
      claim: async (record, work) =>
        queue.run(record.frame.protocol, async () => {
          await work()
          return true
        }),
      attach: () => () => {
        attached = false
      },
    })
    adapter = capture.mock.results[0]?.value
    capture.mockRestore()
    changes = watch.mock.results[0]?.value
    watch.mockRestore()
    owner = binding.delivery.owner
    executor = binding.delivery.executor
    const unbind = binding.attach(openedDeliveryContext, {
      prepare: async () => ({ remaining: rows.size }),
      handoff: async () => {},
      deliver: invoke,
      completed: async () => {},
      eligible: (record) => eligible(record.frame.id),
    })
    detach = async () => {
      await unbind()
    }
    claim = async (record, work) => binding.claim(record, work)
  } else {
    adapter = local.createLocalDeliveryAdapter({
      key,
      pending: { ...createPendingDrainDouble(), list: async () => [...rows.values()], complete },
      completion,
      deliver: invoke,
      finish: async (debt) => {
        if (rows.has(debt.id)) throw new Error('Record remains pending')
        return { kind: 'settled' }
      },
      finishChanges: changes,
      writeVersion: () => 1,
      failureSignal: failure.signal,
    })
    if (mode === 'adapter-double')
      adapter = createDeliveryAdapterDouble({
        key,
        rows,
        delivered: completed,
        changes,
        failure,
        deliver: invoke,
      })
    executor = createDeliveryExecutor({
      owner,
      adapter,
      now: Date.now,
      retry: {
        dispatchInitialMs: 100,
        dispatchMaxMs: 15000,
        finishInitialMs: 100,
        finishMaxMs: 15000,
      },
    })
    claim = async (record, work) => {
      if (record.frame.groupID !== key.groupID || record.frame.incarnation !== key.incarnation)
        throw new Error('Wrong key')
      return adapter.claim(record.frame.protocol, async () => {
        const saved = rows.get(record.frame.id)
        if (!saved) return false
        if (JSON.stringify(saved.frame) !== JSON.stringify(record.frame))
          throw new Error('Wrong occurrence')
        await work()
        return true
      })
    }
    detach = async () => {
      attached = false
      if (active > 0) await new Promise<void>((resolve) => drains.add(resolve))
    }
  }

  return {
    key,
    owner,
    executor,
    adapter,
    complete,
    plant: async (records) => {
      for (const record of records) rows.set(record.frame.id, record)
    },
    remove: async (id) => {
      rows.delete(id)
    },
    cover: async () => {},
    setHandler: (next) => {
      handler = next
    },
    request(next = () => true) {
      eligible = next
      executor.request('chat', () =>
        owner.activeIDs('chat').map((id) => ({ id, eligible: () => eligible(id) })),
      )
    },
    changed: changes.changed,
    stopped: (ids, generation = executor.generation) =>
      new DeliveryAttemptStopped({ key, ids, generation }),
    binding: { generation: executor.generation, claim, detach },
    close: async () => {
      executor.stopAdmission()
      failure.abort(new Error('Fixture closed'))
      await detach()
    },
  }
}
