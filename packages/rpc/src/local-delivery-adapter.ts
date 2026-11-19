import { createKeyedQueue } from '@sozai/async'

import type { GroupKey } from './control/types.js'
import type { PendingAppFrame, PendingAppFrames } from './crypto.js'
import type { GroupTransaction, HandlerCompletion } from './handler-completion.js'
import type { DeliveryAdapter, FinishChanges, FinishResult } from './record-delivery-executor.js'
import type { FinishDebt } from './record-delivery-owner.js'

export function createLocalDeliveryAdapter(params: {
  key: GroupKey
  pending: PendingAppFrames
  completion: HandlerCompletion<GroupTransaction>
  deliver(record: PendingAppFrame): Promise<void>
  finish(debt: FinishDebt): Promise<FinishResult>
  finishChanges: FinishChanges
  writeVersion(): number
  failureSignal?: AbortSignal
}): DeliveryAdapter {
  const { key, completion, pending, finishChanges } = params
  if (completion.key.groupID !== key.groupID || completion.key.incarnation !== key.incarnation)
    throw new TypeError('Local delivery completion key mismatch')
  const claims = createKeyedQueue<string>()
  const completed = new Set<string>()
  return {
    async snapshot(protocol, known, read) {
      const records = await pending.list()
      const writeVersion = params.writeVersion()
      const present = new Set(records.map((record) => record.frame.id))
      return {
        protocol,
        read,
        writeVersion,
        pending: records.filter((record) => record.frame.protocol === protocol),
        absent: known
          .filter((id) => !present.has(id))
          .map((id) => ({
            id,
            outcome: completed.has(id) ? 'delivered' : 'removed',
          })),
      }
    },
    claim: (protocol, work) => claims.run(protocol, work),
    async deliver(record) {
      if (record.frame.groupID !== key.groupID || record.frame.incarnation !== key.incarnation)
        throw new TypeError('Local delivery record key mismatch')
      let failure: { error: unknown } | null = null
      try {
        await params.deliver(record)
      } catch (error) {
        failure = { error }
      }
      // A handler can commit canonical completion and then throw. Prove that outcome
      // through completion and a fresh read, rather than treating index removal as success.
      if (
        failure !== null &&
        (await pending.list()).some((entry) => entry.frame.id === record.frame.id)
      )
        throw failure.error
      await completion.complete([record.frame.id])
      if ((await pending.list()).some((entry) => entry.frame.id === record.frame.id))
        throw new Error('Local completion left a pending record')
      completed.add(record.frame.id)
      if (failure !== null) throw failure.error
    },
    async finish(debt) {
      const revision = finishChanges.current()
      const result = await params.finish(debt)
      return result.kind === 'deferred' ? { ...result, revision } : result
    },
    finishRevision: () => finishChanges.current(),
    waitForFinishChange: (revision, signal) => finishChanges.wait(revision, signal),
    failureSignal: params.failureSignal,
  }
}
