import { createKeyedQueue } from '@sozai/async'

import type { GroupKey } from './control/types.js'
import type { PendingAppFrame, PendingAppFrames } from './crypto.js'
import type { GroupTransaction, HandlerCompletion } from './handler-completion.js'
import type { DeliveryAdapter, FinishChanges, FinishResult } from './record-delivery-executor.js'
import type { FinishDebt } from './record-delivery-owner.js'

/** Pending storage must never list a completed ID again. */
export function createLocalDeliveryAdapter(params: {
  key: GroupKey
  pending: PendingAppFrames
  completion: HandlerCompletion<GroupTransaction>
  deliver(record: PendingAppFrame): Promise<void>
  completedByDeliver?: boolean
  claim?<T>(protocol: string, work: () => Promise<T>): Promise<T>
  /** A supplied absence proof comes from a snapshot read after this record's last delivery. */
  finish(debt: FinishDebt, pendingAbsent?: boolean): Promise<FinishResult>
  finishChanges: FinishChanges
  writeVersion(): number
  failureSignal?: AbortSignal
  isActive?: () => boolean
}): DeliveryAdapter {
  const { key, completion, pending, finishChanges } = params
  if (completion.key.groupID !== key.groupID || completion.key.incarnation !== key.incarnation)
    throw new TypeError('Local delivery completion key mismatch')
  const claims = createKeyedQueue<string>()
  const absent = new Map<string, Set<string>>()
  const completed = new Set<string>()
  const completionChecks = new Map<string, string>()
  return {
    isActive: params.isActive,
    async snapshot(protocol, known, read) {
      const writeVersion = params.writeVersion()
      const records = await pending.list()
      const present = new Set(records.map((record) => record.frame.id))
      // Pending IDs identify immutable opened occurrences: once removed they cannot
      // be reinserted. Keep only this read's known absences, bounded by active work.
      absent.set(protocol, new Set(known.filter((id) => !present.has(id))))
      const active = new Set(known)
      for (const [id, checkedProtocol] of completionChecks) {
        if (checkedProtocol === protocol && !active.has(id)) completionChecks.delete(id)
      }
      for (const id of known) {
        if (!completionChecks.has(id)) continue
        if (!present.has(id)) {
          // Classifies only; this does not retry mls-rpc's failed coverage advance.
          await completion.complete([id])
          completed.add(id)
        }
        completionChecks.delete(id)
      }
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
    claim: (protocol, work) =>
      params.claim ? params.claim(protocol, work) : claims.run(protocol, work),
    async deliver(record) {
      if (record.frame.groupID !== key.groupID || record.frame.incarnation !== key.incarnation)
        throw new TypeError('Local delivery record key mismatch')
      absent.get(record.frame.protocol)?.delete(record.frame.id)
      try {
        await params.deliver(record)
        if (!params.completedByDeliver) await completion.complete([record.frame.id])
        completed.add(record.frame.id)
      } catch (error) {
        // Either promise may reject after committing the pending-row removal.
        completionChecks.set(record.frame.id, record.frame.protocol)
        throw error
      }
    },
    async finish(debt) {
      const revision = finishChanges.current()
      const result = await params.finish(
        debt,
        absent.get(debt.record.frame.protocol)?.has(debt.id) ?? false,
      )
      if (result.kind === 'settled') {
        completed.delete(debt.id)
        absent.get(debt.record.frame.protocol)?.delete(debt.id)
      }
      return result.kind === 'deferred' ? { ...result, revision } : result
    },
    finishRevision: () => finishChanges.current(),
    waitForFinishChange: (revision, signal) => finishChanges.wait(revision, signal),
    failureSignal: params.failureSignal,
  }
}
