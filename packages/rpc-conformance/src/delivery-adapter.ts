import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { type DeliveryExecutorFixture, deliveryTurn } from './delivery-executor.js'
import { deliveryDebt } from './delivery-owner.js'
import type {
  ConformanceProtocolSnapshot,
  ConformanceRecordDeliveryOwner,
} from './delivery-types.js'
import type { ConformanceStoragePendingAppFrame } from './persistence-fixture.js'

export type DeliveryAdapterFixture = Pick<
  DeliveryExecutorFixture,
  'key' | 'owner' | 'close' | 'adapter' | 'plant' | 'changed'
> & {
  complete(id: string): Promise<void>
  remove(id: string): Promise<void>
  cover(record: ConformanceStoragePendingAppFrame): Promise<void>
  setHandler(handler: (record: ConformanceStoragePendingAppFrame) => Promise<void>): void
  binding?: {
    setOwns(owns: boolean): void
    generation: number
    claim(record: ConformanceStoragePendingAppFrame, work: () => Promise<void>): Promise<boolean>
    detach(): Promise<void>
  }
}
export type DeliveryAdapterConformanceParams = {
  label: string
  create(): Promise<DeliveryAdapterFixture>
}

function expectDelivered(
  owner: ConformanceRecordDeliveryOwner,
  snapshot: ConformanceProtocolSnapshot,
) {
  const lifecycle = owner.status('one')?.lifecycle
  if (lifecycle?.kind === 'settled') expect(lifecycle.outcome).toBe('delivered')
  else if (lifecycle?.kind === 'active' && lifecycle.phase === 'finishing')
    expect(owner.finishDebt('one')).not.toBeNull()
  else expect(snapshot.absent).toContainEqual({ id: 'one', outcome: 'delivered' })
}

export function testDeliveryAdapterConformance(params: DeliveryAdapterConformanceParams): void {
  describe(`DeliveryAdapter -- ${params.label}`, () => {
    async function setup() {
      const f = await params.create()
      onTestFinished(() => f.close())
      const debt = deliveryDebt(f.key)
      await f.plant([debt.record])
      f.owner.register(debt.record)
      return { ...f, debt }
    }

    test('snapshot is protocol scoped and classifies canonical completion separately from removal', async () => {
      const { adapter, owner, remove, debt, plant, key } = await setup()
      const other = deliveryDebt(key, 'other').record
      other.frame.protocol = 'other'
      await plant([other])
      const initial = await adapter.snapshot('chat', ['one'], owner.version())
      expect(initial.pending.map((record) => record.frame.id)).toEqual(['one'])
      expect(initial.absent).toEqual([])
      await adapter.deliver(debt.record)
      const completed = await adapter.snapshot('chat', ['one'], owner.version())
      expectDelivered(owner, completed)
      const removed = deliveryDebt(key, 'removed').record
      await plant([removed])
      owner.register(removed)
      await remove('removed')
      expect((await adapter.snapshot('chat', ['removed'], owner.version())).absent).toContainEqual({
        id: 'removed',
        outcome: 'removed',
      })
    })

    test('finishing refuses a still-pending row', async () => {
      const { adapter, debt } = await setup()
      const outcome = await adapter.finish(debt).catch(() => ({ kind: 'refused' }))
      expect(outcome.kind).not.toBe('settled')
    })

    test('a snapshot containing the durable row cannot authorize finishing', async () => {
      const { adapter, owner, debt } = await setup()
      const snapshot = await adapter.snapshot('chat', ['one'], owner.version())
      expect(snapshot.pending.map((record) => record.frame.id)).toEqual(['one'])
      const outcome = await adapter.finish(debt).catch(() => ({ kind: 'refused' }))
      expect(outcome.kind).not.toBe('settled')
    })

    test('claims serialize the same protocol through asynchronous work', async () => {
      const { adapter } = await setup()
      const entered = defer<void>()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const order: Array<string> = []
      const first = adapter.claim('chat', async () => {
        order.push('first')
        entered.resolve()
        await release.promise
        order.push('released')
      })
      await entered.promise
      const second = adapter.claim('chat', async () => {
        order.push('second')
      })
      await adapter.claim('other', async () => {
        order.push('other')
      })
      await deliveryTurn()
      expect(order).toEqual(['first', 'other'])
      release.resolve()
      await Promise.all([first, second])
      expect(order).toEqual(['first', 'other', 'released', 'second'])
    })

    test('delivery refuses wrong keys before calling the host', async () => {
      const { adapter, debt, setHandler } = await setup()
      const handler = vi.fn(async () => {})
      setHandler(handler)
      for (const key of [{ groupID: 'other' }, { incarnation: debt.key.incarnation + 1 }])
        await expect(
          adapter.deliver({ ...debt.record, frame: { ...debt.record.frame, ...key } }),
        ).rejects.toThrow()
      expect(handler).not.toHaveBeenCalled()
    })

    test('ambiguous completion is classified, then finishing survives absence', async () => {
      const f = await setup()
      const error = new Error('after commit')
      const handler = vi.fn(async (record: ConformanceStoragePendingAppFrame) => {
        await f.complete(record.frame.id)
        throw error
      })
      f.setHandler(handler)
      await expect(f.adapter.deliver(f.debt.record)).rejects.toBe(error)
      const snapshot = await f.adapter.snapshot('chat', ['one'], f.owner.version())
      expect(snapshot.pending).toEqual([])
      expectDelivered(f.owner, snapshot)
      await f.cover(f.debt.record)
      expect(await f.adapter.finish(f.debt)).toEqual({ kind: 'settled' })
    })

    test('finish revisions do not lose a change preceding waiter installation and reject foreign generations', async () => {
      const { adapter, changed } = await setup()
      const before = adapter.finishRevision()
      changed()
      const controller = new AbortController()
      const after = await adapter.waitForFinishChange(before, controller.signal)
      expect(after.generation).toBe(before.generation)
      expect(after.version).toBeGreaterThan(before.version)
      await expect(
        adapter.waitForFinishChange(
          { ...after, generation: after.generation + 1 },
          controller.signal,
        ),
      ).rejects.toThrow()
      const waiting = adapter.waitForFinishChange(after, controller.signal)
      const error = new Error('abort')
      controller.abort(error)
      await expect(waiting).rejects.toBe(error)
    })
  })
}

export function testDeliveryBindingConformance(params: DeliveryAdapterConformanceParams): void {
  describe(`OpenedDeliveryBinding -- ${params.label}`, () => {
    async function setup() {
      const f = await params.create()
      onTestFinished(() => f.close())
      const debt = deliveryDebt(f.key)
      await f.plant([debt.record])
      f.owner.register(debt.record)
      if (!f.binding) throw new Error('Missing opened binding')
      return { ...f, binding: f.binding, debt }
    }
    test('binding fences key and occurrence before work, and refuses removed rows', async () => {
      const { binding, debt, remove } = await setup()
      const work = vi.fn(async () => {})
      for (const change of [
        { groupID: 'other' },
        { incarnation: debt.key.incarnation + 1 },
        { topicID: 'other' },
        { protocol: 'other' },
        { segment: 99 },
        { position: '999' },
      ])
        await expect(
          binding.claim({ ...debt.record, frame: { ...debt.record.frame, ...change } }, work),
        ).rejects.toThrow()
      expect(
        await binding.claim(
          { ...debt.record, frame: { ...debt.record.frame, id: 'missing' } },
          work,
        ),
      ).toBe(false)
      expect(work).not.toHaveBeenCalled()
      expect(await binding.claim(debt.record, work)).toBe(true)
      expect(work).toHaveBeenCalledTimes(1)
      await remove('one')
      expect(await binding.claim(debt.record, work)).toBe(false)
      expect(work).toHaveBeenCalledTimes(1)
    })

    test('a source that disowns a record cannot dispatch it', async () => {
      const f = await setup()
      const handler = vi.fn(async () => {})
      f.setHandler(handler)
      f.binding.setOwns(false)
      await expect(f.adapter.deliver(f.debt.record)).rejects.toThrow()
      expect(handler).not.toHaveBeenCalled()
      expect((await f.adapter.snapshot('chat', ['one'], f.owner.version())).pending).toHaveLength(1)
    })

    test('detach waits for started callbacks and prevents future calls to that source', async () => {
      const f = await setup()
      const entered = defer<void>()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const handler = vi.fn(async () => {
        entered.resolve()
        await release.promise
      })
      f.setHandler(handler)
      const delivery = f.adapter.deliver(f.debt.record)
      await entered.promise
      let detached = false
      const detach = Promise.all([f.binding.detach(), f.binding.detach()]).then(() => {
        detached = true
      })
      await deliveryTurn()
      expect(detached).toBe(false)
      release.resolve()
      await Promise.all([delivery, detach])
      await expect(f.adapter.deliver(f.debt.record)).rejects.toThrow()
      expect(handler).toHaveBeenCalledTimes(1)
    })
  })
}
