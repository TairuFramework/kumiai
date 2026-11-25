import { createPendingDrainDouble } from '@kumiai/rpc-conformance'

import type { GroupTransaction, HandlerCompletion } from '../../src/handler-completion.js'
import { createLocalDeliveryAdapter } from '../../src/local-delivery-adapter.js'
import {
  normaliseOpenedAppHandler,
  type OpenedDeliveryBinding,
  type OpenedDeliveryContext,
  requireOpenedDeliveryContext,
} from '../../src/opened-delivery.js'
import { createDeliveryExecutor, createFinishChanges } from '../../src/record-delivery-executor.js'
import { createRecordDeliveryOwner } from '../../src/record-delivery-owner.js'

export function createDeliveryBinding(
  params: Omit<OpenedDeliveryBinding, 'generation' | 'delivery'>,
): OpenedDeliveryBinding {
  const key = Object.freeze({ ...params.key })
  const owner = createRecordDeliveryOwner(key)
  const sources = new Set<Parameters<OpenedDeliveryBinding['attach']>[1]>()
  const acknowledgements = new Map<string, Set<Parameters<OpenedDeliveryBinding['attach']>[1]>>()
  const started = new Map<Parameters<OpenedDeliveryBinding['attach']>[1], Set<Promise<void>>>()
  async function track(
    source: Parameters<OpenedDeliveryBinding['attach']>[1],
    work: () => Promise<void>,
  ) {
    const calls = started.get(source) ?? new Set<Promise<void>>()
    started.set(source, calls)
    const call = work()
    calls.add(call)
    try {
      await call
    } finally {
      calls.delete(call)
      if (calls.size === 0) started.delete(source)
    }
  }
  const changes = createFinishChanges(1)
  let context: OpenedDeliveryContext | undefined
  const hasCoverage = () =>
    [...sources].some((source) => (source.coverage?.capture([]).length ?? 0) > 0)
  const completion: HandlerCompletion<GroupTransaction> = params.completion ?? {
    key,
    async complete(ids) {
      // This miniature provider cannot attest or advance a live cursor.
      if (ids.length > 0 && hasCoverage()) throw new Error('Fixture has no coverage provider')
      for (const id of ids) await params.complete(id)
      if ((await params.list()).some((record) => ids.includes(record.frame.id)))
        throw new Error('Fixture record remains pending')
    },
    async transact() {
      throw new Error('Fixture has no transaction provider')
    },
  }
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { ...createPendingDrainDouble(), list: params.list, complete: params.complete },
    completion,
    completedByDeliver: true,
    deliver: async (record) => {
      const source = [...sources].find(
        (candidate) =>
          candidate.canDeliver?.() !== false &&
          candidate.owns?.(record) !== false &&
          candidate.eligible?.(record) !== false,
      )
      if (!source) throw new Error('Fixture has no delivery dispatcher')
      acknowledgements.set(
        record.frame.id,
        new Set([...sources].filter((source) => source.owns?.(record) !== false)),
      )
      if (!context) throw new Error('Fixture has no delivery context')
      const admittedContext = context
      await track(source, () =>
        normaliseOpenedAppHandler({
          deliver: source.handler ?? source.deliver,
          completion,
          openedDeliveryContext: admittedContext,
        }).deliver(record),
      )
    },
    finish: async (debt) => {
      if ((await params.list()).some((record) => record.frame.id === debt.id))
        throw new Error('Fixture record remains pending')
      if (debt.coverage.length > 0 || hasCoverage())
        throw new Error('Fixture has no coverage provider')
      for (const source of acknowledgements.get(debt.id) ?? []) {
        await track(source, () => source.completed(debt.id))
        acknowledgements.get(debt.id)?.delete(source)
      }
      acknowledgements.delete(debt.id)
      return { kind: 'settled' }
    },
    finishChanges: changes,
    writeVersion: () => 0,
    failureSignal: params.failureSignal,
  })
  const executor = createDeliveryExecutor({
    owner,
    adapter,
    now: () => Date.now(),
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
    completion,
    delivery: Object.freeze({ owner, executor }),
    attach(nextContext, source) {
      requireOpenedDeliveryContext(nextContext)
      if (context && context !== nextContext)
        throw new TypeError('Fixture coordinator context mismatch')
      context = nextContext
      let unsubscribe = () => {}
      sources.add(source)
      try {
        unsubscribe = source.subscribeFinishChanges?.(changes.changed) ?? unsubscribe
        source.coverage?.capture([])
        const detach = params.attach(nextContext, source)
        let detached: Promise<void> | undefined
        return () => {
          if (detached) return detached
          sources.delete(source)
          for (const [id, owed] of acknowledgements) {
            owed.delete(source)
            if (owed.size === 0) acknowledgements.delete(id)
          }
          unsubscribe()
          source.revoke?.()
          changes.changed()
          const calls = [...(started.get(source) ?? [])]
          detached = Promise.allSettled(calls).then(async () => {
            try {
              await source.joinStarted?.()
            } finally {
              await detach()
            }
          })
          return detached
        }
      } catch (error) {
        sources.delete(source)
        unsubscribe()
        throw error
      }
    },
    claim(record, work) {
      if (record.frame.groupID !== key.groupID || record.frame.incarnation !== key.incarnation)
        throw new TypeError('Delivery key mismatch')
      return adapter.claim(record.frame.protocol, async () => {
        const saved = (await params.list()).find((entry) => entry.frame.id === record.frame.id)
        if (!saved) return false
        for (const field of [
          'groupID',
          'incarnation',
          'id',
          'topicID',
          'protocol',
          'procedure',
          'segment',
          'position',
        ] as const)
          if (saved.frame[field] !== record.frame[field])
            throw new TypeError('Delivery occurrence mismatch')
        return params.claim(record, work)
      })
    },
  })
}
