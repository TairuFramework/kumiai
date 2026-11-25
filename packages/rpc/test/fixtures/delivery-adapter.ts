import { createKeyedQueue } from '@sozai/async'
import { vi } from 'vitest'

import type { GroupKey } from '../../src/control/types.js'
import type { PendingAppFrame } from '../../src/crypto.js'
import type { DeliveryAdapter, FinishChanges } from '../../src/record-delivery-executor.js'

export function createDeliveryAdapterDouble(params: {
  key: GroupKey
  rows: Map<string, PendingAppFrame>
  delivered: Set<string>
  changes: FinishChanges
  queue?: ReturnType<typeof createKeyedQueue<string>>
  failure: AbortController
  deliver?(record: PendingAppFrame): Promise<void>
}): DeliveryAdapter {
  const { rows, delivered, changes, failure } = params
  const queue = params.queue ?? createKeyedQueue<string>()
  return {
    snapshot: vi.fn(async (protocol: string, known: ReadonlyArray<string>, read: number) => ({
      protocol,
      read,
      writeVersion: 1,
      pending: [...rows.values()].filter((entry) => entry.frame.protocol === protocol),
      absent: known
        .filter((id) => !rows.has(id))
        .map((id) => ({
          id,
          outcome: delivered.has(id) ? ('delivered' as const) : ('removed' as const),
        })),
    })),
    claim: (protocol, work) => queue.run(protocol, work),
    deliver: vi.fn(async (entry) => {
      if (
        entry.frame.groupID !== params.key.groupID ||
        entry.frame.incarnation !== params.key.incarnation
      )
        throw new TypeError('Delivery key mismatch')
      if (params.deliver) await params.deliver(entry)
      rows.delete(entry.frame.id)
      delivered.add(entry.frame.id)
    }),
    finish: vi.fn(async (debt) => {
      if (rows.has(debt.id)) throw new Error('Record remains pending')
      return { kind: 'settled' as const }
    }),
    finishRevision: () => changes.current(),
    waitForFinishChange: (revision, signal) => changes.wait(revision, signal),
    failureSignal: failure.signal,
  }
}
