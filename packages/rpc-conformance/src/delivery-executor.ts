import { defer } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { type DeliveryOwnerFixture, deliveryDebt } from './delivery-owner.js'
import type {
  ConformanceDeliveryAdapter,
  ConformanceDeliveryExecutor,
  ConformanceFinishResult,
} from './delivery-types.js'
import type { ConformanceStoragePendingAppFrame } from './persistence-fixture.js'

export type DeliveryExecutorFixture = DeliveryOwnerFixture & {
  executor: ConformanceDeliveryExecutor
  adapter: ConformanceDeliveryAdapter
  plant(records: Array<ConformanceStoragePendingAppFrame>): Promise<void>
  request(eligible?: (id: string) => boolean): void
  changed(): void
  stopped(ids: Array<string>, generation?: number): Error
}
export type DeliveryExecutorConformanceParams = {
  label: string
  create(): Promise<DeliveryExecutorFixture>
}

function deliveryBody(adapter: ConformanceDeliveryAdapter) {
  const body = vi.isMockFunction(adapter.deliver)
    ? vi.mocked(adapter.deliver).getMockImplementation()
    : adapter.deliver.bind(adapter)
  if (!body) throw new Error('Missing delivery body')
  return body
}

export function testDeliveryExecutorConformance(params: DeliveryExecutorConformanceParams): void {
  describe(`DeliveryExecutor -- ${params.label}`, () => {
    async function setup(ids = ['one']) {
      const f = await params.create()
      onTestFinished(async () => {
        f.executor.stopAdmission()
        await f.close()
      })
      const records = ids.map((id) => deliveryDebt(f.key, id).record)
      await f.plant(records)
      return { ...f, records }
    }

    test('repeated admitted and idle observations share one bounded scope', async () => {
      const f = await setup()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const original = deliveryBody(f.adapter)
      const body = vi.spyOn(f.adapter, 'deliver').mockImplementation(async (record) => {
        await release.promise
        await original(record)
      })
      onTestFinished(() => body.mockRestore())
      f.request()
      await vi.waitFor(() => expect(body).toHaveBeenCalledTimes(1))
      const allocations = vi.spyOn(f.owner, 'scope')
      onTestFinished(() => allocations.mockRestore())
      const scopes = Array.from({ length: 100 }, () => f.executor.admitted())
      expect(allocations).toHaveBeenCalledTimes(1)
      expect(new Set(scopes).size).toBe(1)
      let idle = false
      const scope = scopes[0]
      if (!scope) throw new Error('Missing scope')
      const join = f.owner.join(scope).then(() => {
        idle = true
      })
      expect(idle).toBe(false)
      release.resolve()
      await join
      await f.executor.joinOwnership(scope)
      expect(f.owner.isSettled('one')).toBe(true)
    })

    test('fail-fast health cannot release protected ownership or detach', async () => {
      const f = await setup()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const body = vi.spyOn(f.adapter, 'deliver').mockImplementation(async () => {
        await release.promise
      })
      onTestFinished(() => body.mockRestore())
      f.request()
      await vi.waitFor(() => expect(body).toHaveBeenCalledTimes(1))
      const scope = f.executor.admitted()
      const error = new Error('terminal')
      f.owner.fail(error)
      await expect(f.owner.join(scope)).rejects.toBe(error)
      let owned = true
      const ownership = f.executor.joinOwnership(scope).then(() => {
        owned = false
      })
      const detach = vi.fn(async () => {})
      const transfer = f.executor.transfer(scope, detach)
      expect(owned).toBe(true)
      expect(detach).not.toHaveBeenCalled()
      release.resolve()
      await Promise.all([ownership, transfer])
      expect(detach).toHaveBeenCalledTimes(1)
    })

    test('finishing retries after row removal without redispatch', async () => {
      const f = await setup()
      const finish = vi
        .spyOn(f.adapter, 'finish')
        .mockRejectedValueOnce(new Error('cursor'))
        .mockResolvedValue({ kind: 'settled' })
      const deliver = vi.spyOn(f.adapter, 'deliver')
      onTestFinished(() => {
        finish.mockRestore()
        deliver.mockRestore()
      })
      f.request()
      await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
      expect(finish.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(f.owner.finishDebt('one')).toBeNull()
    })

    test('a successor and competing claim cannot overtake finishing', async () => {
      const f = await setup(['one', 'two'])
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const finish = vi.spyOn(f.adapter, 'finish').mockImplementation(async () => {
        await release.promise
        return { kind: 'settled' }
      })
      const deliver = vi.spyOn(f.adapter, 'deliver')
      onTestFinished(() => {
        finish.mockRestore()
        deliver.mockRestore()
      })
      f.request()
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1))
      let competed = false
      const competitor = f.adapter.claim('chat', async () => {
        competed = true
      })
      await f.adapter.claim('other', async () => {})
      expect(competed).toBe(false)
      expect(deliver).toHaveBeenCalledTimes(1)
      release.resolve()
      await vi.waitFor(() => expect(f.owner.isSettled('two')).toBe(true))
      await competitor
      expect(deliver.mock.calls.map(([record]) => record.frame.id)).toEqual(['one', 'two'])
    })

    test('deferred finish waits for a revision and stop releases only execution', async () => {
      const f = await setup([])
      const debt = deliveryDebt(f.key)
      f.owner.register(debt.record)
      f.owner.completionCommitted({ key: f.key, ids: ['one'], writeVersion: 1 }, [debt])
      const finish = vi.spyOn(f.adapter, 'finish').mockImplementation(
        async (): Promise<ConformanceFinishResult> => ({
          kind: 'deferred',
          topicID: debt.topicID,
          after: null,
          target: '001',
          reason: 'prefix-unproven',
          revision: f.adapter.finishRevision(),
        }),
      )
      onTestFinished(() => finish.mockRestore())
      f.request()
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1))
      expect(f.owner.isSettled('one')).toBe(false)
      f.changed()
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(2))
      f.executor.stopAdmission()
      await f.executor.joinOwnership(f.executor.admitted())
      expect(f.owner.status('one')?.lifecycle).toMatchObject({
        phase: 'finishing',
        execution: 'ready',
        failure: null,
      })
      expect(f.owner.finishDebt('one')).not.toBeNull()
    })

    test('stopped attempts are excluded from fresh observations', async () => {
      const f = await setup(['x', 'y'])
      const stop = defer<void>()
      const release = defer<void>()
      onTestFinished(() => {
        stop.resolve()
        release.resolve()
      })
      let eligibleX = true
      const original = deliveryBody(f.adapter)
      const deliver = vi.spyOn(f.adapter, 'deliver').mockImplementation(async (record) => {
        if (record.frame.id === 'x') {
          await stop.promise
          throw f.stopped(['x'])
        }
        await release.promise
        await original(record)
      })
      onTestFinished(() => deliver.mockRestore())
      const eligible = (id: string) => id !== 'x' || eligibleX
      f.request(eligible)
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
      const old = f.executor.admitted()
      f.request(eligible)
      eligibleX = false
      stop.resolve()
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(2))
      const fresh = f.executor.admitted()
      expect(fresh).not.toBe(old)
      release.resolve()
      await vi.waitFor(() => expect(f.owner.isSettled('y')).toBe(true))
      f.executor.stopAdmission()
      await f.executor.joinOwnership(fresh)
      await f.owner.join(fresh)
      expect(f.owner.status('x')?.lifecycle).toMatchObject({
        phase: 'pending',
        execution: 'ready',
        failure: null,
      })
      expect(f.owner.isSettled('y')).toBe(true)
      f.owner.removeCommitted({ key: f.key, ids: ['x'], writeVersion: 2, reason: 'removed' })
      await f.owner.join(old)
    })

    test('wrong generation stopped errors remain failures and retryNow retries dispatch', async () => {
      const f = await setup()
      const original = deliveryBody(f.adapter)
      let eligible = true
      const body = vi
        .spyOn(f.adapter, 'deliver')
        .mockImplementationOnce(async () => {
          eligible = false
          throw f.stopped(['one'], f.executor.generation + 1)
        })
        .mockImplementation(original)
      onTestFinished(() => body.mockRestore())
      f.request(() => eligible)
      await vi.waitFor(() => expect(f.owner.failure('chat')).not.toBeNull())
      expect(f.owner.status('one')?.lifecycle).toMatchObject({ execution: 'backoff' })
      eligible = true
      f.executor.retryNow('chat')
      await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
      expect(body).toHaveBeenCalledTimes(2)
    })

    test('stopAdmission during an admitted body preserves finishing but refuses new turns', async () => {
      const f = await setup()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const original = deliveryBody(f.adapter)
      const deliver = vi.spyOn(f.adapter, 'deliver').mockImplementation(async (record) => {
        await release.promise
        await original(record)
      })
      onTestFinished(() => deliver.mockRestore())
      f.request()
      await vi.waitFor(() => expect(deliver).toHaveBeenCalledTimes(1))
      const scope = f.executor.admitted()
      f.executor.stopAdmission()
      release.resolve()
      await f.executor.joinOwnership(scope)
      expect(f.owner.isSettled('one')).toBe(true)
      await f.plant([deliveryDebt(f.key, 'two').record])
      f.request()
      await f.executor.joinTurn('chat')
      expect(deliver).toHaveBeenCalledTimes(1)
    })
  })
}

export function testEmptyDeliveryConformance(params: {
  label: string
  create(): Promise<
    Pick<DeliveryExecutorFixture, 'owner' | 'executor' | 'adapter' | 'close' | 'changed'>
  >
}): void {
  describe(`Delivery without pending storage -- ${params.label}`, () => {
    test('empty turns and repeated idle observations retain no records', async () => {
      const f = await params.create()
      onTestFinished(() => f.close())
      expect(await f.adapter.snapshot('chat', [], 17)).toEqual({
        protocol: 'chat',
        read: 17,
        writeVersion: 17,
        pending: [],
        absent: [],
      })
      f.executor.request('chat', () => [])
      await f.executor.joinTurn('chat')
      const idle = f.executor.admitted()
      await f.owner.join(idle)
      await f.executor.joinOwnership(idle)
      expect(f.owner.snapshot().records).toEqual([])
      f.executor.stopAdmission()
    })
    test('finish changes preserve generation and wake registered observations', async () => {
      const f = await params.create()
      onTestFinished(() => f.close())
      const before = f.adapter.finishRevision()
      const signal = new AbortController()
      const waiting = f.adapter.waitForFinishChange(before, signal.signal)
      f.changed()
      expect(await waiting).toEqual({ generation: before.generation, version: before.version + 1 })
    })
  })
}
