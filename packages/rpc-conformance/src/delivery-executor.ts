import { defer, onAbort } from '@sozai/async'
import { describe, expect, onTestFinished, test, vi } from 'vitest'

import { type DeliveryOwnerFixture, deliveryDebt } from './delivery-owner.js'
import type {
  ConformanceDeliveryAdapter,
  ConformanceDeliveryExecutor,
  ConformanceFinishDebt,
  ConformanceFinishResult,
  ConformanceProtocolSnapshot,
} from './delivery-types.js'
import type { ConformanceStoragePendingAppFrame } from './persistence-fixture.js'

export type DeliveryExecutorFixture = DeliveryOwnerFixture & {
  executor: ConformanceDeliveryExecutor
  adapter: ConformanceDeliveryAdapter
  plant(records: Array<ConformanceStoragePendingAppFrame>): Promise<void>
  request(eligible?: (id: string) => boolean): void
  changed(): void
  setDeliver(
    body: (record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => Promise<void>,
  ): void
  setFinish(
    body: (
      debt: ConformanceFinishDebt,
      next: () => Promise<ConformanceFinishResult>,
    ) => Promise<ConformanceFinishResult>,
  ): void
  setSnapshot(
    body: (
      next: () => Promise<ConformanceProtocolSnapshot>,
    ) => Promise<ConformanceProtocolSnapshot>,
  ): void
  setActive(active: boolean): void
  failAdapter(error: unknown): void
  snapshotPending(): Error
  advanceRetry(): void
  stopped(ids: Array<string>, generation?: number): Error
}
export type DeliveryExecutorConformanceParams = {
  label: string
  create(): Promise<DeliveryExecutorFixture>
}

/** Fixture middleware is installed before the executor captures its ports. */
export function createDeliveryControls(raw: ConformanceDeliveryAdapter) {
  let deliver: Parameters<DeliveryExecutorFixture['setDeliver']>[0] = async (_record, next) =>
    next()
  let finish: Parameters<DeliveryExecutorFixture['setFinish']>[0] = async (_debt, next) => next()
  let snapshot: Parameters<DeliveryExecutorFixture['setSnapshot']>[0] = async (next) => next()
  let active = true
  const failure = new AbortController()
  onAbort(raw.failureSignal, () => failure.abort(raw.failureSignal?.reason))
  return {
    adapter: Object.freeze({
      ...raw,
      deliver: (record: ConformanceStoragePendingAppFrame) =>
        deliver(record, () => raw.deliver(record)),
      finish: (debt: ConformanceFinishDebt) => finish(debt, () => raw.finish(debt)),
      snapshot: (protocol: string, known: ReadonlyArray<string>, read: number) =>
        snapshot(() => raw.snapshot(protocol, known, read)),
      isActive: () => active && raw.isActive?.() !== false,
      failureSignal: failure.signal,
    }),
    setDeliver: (body: Parameters<DeliveryExecutorFixture['setDeliver']>[0]) => {
      deliver = body
    },
    setFinish: (body: Parameters<DeliveryExecutorFixture['setFinish']>[0]) => {
      finish = body
    },
    setSnapshot: (body: Parameters<DeliveryExecutorFixture['setSnapshot']>[0]) => {
      snapshot = body
    },
    setActive: (value: boolean) => {
      active = value
    },
    failAdapter: (error: unknown) => failure.abort(error),
  }
}

export async function deliveryTurn(): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, 0))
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
      const body = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => {
          await release.promise
          await next()
        },
      )
      f.setDeliver(body)
      f.request()
      await vi.waitFor(() => expect(body).toHaveBeenCalledTimes(1))
      const scopes = Array.from({ length: 100 }, () => f.executor.admitted())
      expect(new Set(scopes).size).toBe(1)
      let idle = false
      const scope = scopes[0]
      if (!scope) throw new Error('Missing scope')
      const join = f.owner.join(scope).then(() => {
        idle = true
      })
      await deliveryTurn()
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
      const body = vi.fn(async () => {
        await release.promise
      })
      f.setDeliver(body)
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
      await deliveryTurn()
      expect(owned).toBe(true)
      expect(detach).not.toHaveBeenCalled()
      release.resolve()
      await Promise.all([ownership, transfer])
      expect(detach).toHaveBeenCalledTimes(1)
    })

    test('finishing retries after row removal without redispatch', async () => {
      const f = await setup()
      let calls = 0
      const finish = vi.fn(async () => {
        if (++calls === 1) throw new Error('cursor')
        return { kind: 'settled' as const }
      })
      const deliver = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => next(),
      )
      f.setFinish(finish)
      f.setDeliver(deliver)
      f.request()
      await vi.waitFor(() => expect(f.owner.failure('chat')).not.toBeNull())
      f.advanceRetry()
      await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
      expect(finish.mock.calls.length).toBeGreaterThanOrEqual(2)
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(f.owner.finishDebt('one')).toBeNull()
    })

    test('a successor and competing claim cannot overtake finishing', async () => {
      const f = await setup(['one', 'two'])
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const finish = vi.fn(async () => {
        await release.promise
        return { kind: 'settled' as const }
      })
      const deliver = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => next(),
      )
      f.setFinish(finish)
      f.setDeliver(deliver)
      f.request()
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1))
      let competed = false
      const competitor = f.adapter.claim('chat', async () => {
        competed = true
      })
      await deliveryTurn()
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
      const finish = vi.fn(
        async (): Promise<ConformanceFinishResult> => ({
          kind: 'deferred',
          topicID: debt.topicID,
          after: null,
          target: '001',
          reason: 'prefix-unproven',
          revision: f.adapter.finishRevision(),
        }),
      )
      f.setFinish(finish)
      f.request()
      await vi.waitFor(() => expect(finish).toHaveBeenCalledTimes(1))
      await deliveryTurn()
      expect(f.owner.isSettled('one')).toBe(false)
      expect(finish).toHaveBeenCalledTimes(1)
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
      const deliver = vi.fn(
        async (record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => {
          if (record.frame.id === 'x') {
            await stop.promise
            throw f.stopped(['x'])
          }
          await release.promise
          await next()
        },
      )
      f.setDeliver(deliver)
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
      let eligible = true
      let calls = 0
      const body = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => {
          if (++calls === 1) {
            eligible = false
            throw f.stopped(['one'], f.executor.generation + 1)
          }
          await next()
        },
      )
      f.setDeliver(body)
      f.request(() => eligible)
      await vi.waitFor(() => expect(f.owner.failure('chat')).not.toBeNull())
      expect(f.owner.status('one')?.lifecycle).toMatchObject({ execution: 'backoff' })
      eligible = true
      f.executor.retryNow('chat')
      await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
      expect(body).toHaveBeenCalledTimes(2)
    })

    test.each([false, true])(
      'snapshot rejection pending=%s retries without false health',
      async (pending) => {
        const f = await setup()
        let reads = 0
        const failure = pending ? f.snapshotPending() : new Error('snapshot')
        f.setSnapshot(async (next) => {
          if (++reads === 1) throw failure
          return next()
        })
        const notices: Array<unknown> = []
        const subscription = f.owner.subscribeDiscovery((event) => {
          if (event.failure) notices.push(event.failure.error)
        })
        onTestFinished(() => subscription.unsubscribe())
        f.request()
        await f.executor.joinTurn('chat')
        await deliveryTurn()
        expect(reads).toBe(1)
        expect(notices).toEqual(pending ? [] : [failure])
        f.advanceRetry()
        await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
        expect(reads).toBeGreaterThan(1)
      },
    )

    test('adapter abort fails the owner and refuses subsequent requests', async () => {
      const f = await setup()
      const failure = new Error('adapter failed')
      f.failAdapter(failure)
      await deliveryTurn()
      expect(f.owner.isFailed()).toBe(true)
      expect(f.owner.failure()?.error).toBe(failure)
      const body = vi.fn(async () => {})
      f.setDeliver(body)
      f.request()
      await f.executor.joinTurn('chat')
      await deliveryTurn()
      expect(body).not.toHaveBeenCalled()
    })

    test('inactive adapter stops turns before discovery or delivery', async () => {
      const f = await setup()
      const snapshot = vi.fn(async (next: () => Promise<ConformanceProtocolSnapshot>) => next())
      f.setSnapshot(snapshot)
      f.setActive(false)
      f.request()
      await f.executor.joinTurn('chat')
      await deliveryTurn()
      expect(snapshot).not.toHaveBeenCalled()
      expect(f.owner.isSettled('one')).toBe(false)
    })

    test('terminalDrain captures pending work and ownership APIs reject foreign scopes', async () => {
      const f = await setup()
      const record = f.records[0]
      if (!record) throw new Error('Missing record')
      f.owner.register(record)
      const scope = f.executor.terminalDrain()
      let settled = false
      const join = f.owner.join(scope).then(() => {
        settled = true
      })
      await deliveryTurn()
      expect(settled).toBe(false)
      await expect(f.executor.joinOwnership({ ...f.executor.admitted() })).rejects.toBeInstanceOf(
        TypeError,
      )
      const detach = vi.fn(async () => {})
      await expect(
        f.executor.transfer({ ...f.executor.admitted() }, detach),
      ).rejects.toBeInstanceOf(TypeError)
      expect(detach).not.toHaveBeenCalled()
      f.owner.removeCommitted({ key: f.key, ids: ['one'], writeVersion: 2, reason: 'removed' })
      await join
    })

    test('ambiguous committed delivery finishes without redispatch', async () => {
      const f = await setup()
      const deliver = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => {
          await next()
          throw new Error('after commit')
        },
      )
      const finish = vi.fn(
        async (_debt: ConformanceFinishDebt, next: () => Promise<ConformanceFinishResult>) =>
          next(),
      )
      f.setDeliver(deliver)
      f.setFinish(finish)
      f.request()
      await vi.waitFor(() => expect(f.owner.isSettled('one')).toBe(true))
      f.executor.retryNow()
      await f.executor.joinTurn('chat')
      await deliveryTurn()
      expect(deliver).toHaveBeenCalledTimes(1)
      expect(finish).toHaveBeenCalled()
    })

    test('stopAdmission during an admitted body preserves finishing but refuses new turns', async () => {
      const f = await setup()
      const release = defer<void>()
      onTestFinished(() => release.resolve())
      const deliver = vi.fn(
        async (_record: ConformanceStoragePendingAppFrame, next: () => Promise<void>) => {
          await release.promise
          await next()
        },
      )
      f.setDeliver(deliver)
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
      await deliveryTurn()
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
      expect(await f.adapter.snapshot('chat', [], 17)).toMatchObject({
        protocol: 'chat',
        read: 17,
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
    test('empty adapter claims serialize asynchronous work', async () => {
      const f = await params.create()
      onTestFinished(() => f.close())
      const release = defer<void>()
      const entered = defer<void>()
      onTestFinished(() => release.resolve())
      const first = f.adapter.claim('chat', async () => {
        entered.resolve()
        await release.promise
      })
      await entered.promise
      let secondEntered = false
      const second = f.adapter.claim('chat', async () => {
        secondEntered = true
      })
      await deliveryTurn()
      expect(secondEntered).toBe(false)
      release.resolve()
      await Promise.all([first, second])
      expect(secondEntered).toBe(true)
    })
    test('finish changes preserve generation and wake registered observations', async () => {
      const f = await params.create()
      onTestFinished(() => f.close())
      const before = f.adapter.finishRevision()
      const signal = new AbortController()
      const waiting = f.adapter.waitForFinishChange(before, signal.signal)
      f.changed()
      const after = await waiting
      expect(after.generation).toBe(before.generation)
      expect(after.version).toBeGreaterThan(before.version)
    })
  })
}
