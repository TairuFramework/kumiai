import { createKeyedQueue, defer } from '@sozai/async'
import { afterEach, describe, expect, test, vi } from 'vitest'

import type { PendingAppFrame, PendingAppFrames } from '../src/crypto.js'
import type { GroupTransaction, HandlerCompletion } from '../src/handler-completion.js'
import { createLocalDeliveryAdapter } from '../src/local-delivery-adapter.js'
import {
  createDeliveryExecutor,
  createFinishChanges,
  type DeliveryAdapter,
  DeliveryAttemptStopped,
  DeliverySnapshotPending,
  type FinishResult,
} from '../src/record-delivery-executor.js'
import { createRecordDeliveryOwner, type DeliveryEvent } from '../src/record-delivery-owner.js'

const key = { groupID: 'group', incarnation: 1 }
function record(id: string, protocol = 'chat'): PendingAppFrame {
  return {
    frame: { ...key, id, protocol, topicID: 'topic', segment: 1, position: id, procedure: 'event' },
    payload: new Uint8Array([1]),
    senderDID: 'did:key:sender',
    epoch: 1,
    idempotencyKey: id,
  }
}
async function until(check: () => boolean) {
  for (let turn = 0; turn < 500; turn++) {
    if (check()) return
    await Promise.resolve()
  }
  expect(check(), 'expected post-state after microtasks').toBe(true)
}
function fixture(records = [record('one')]) {
  vi.useFakeTimers()
  const owner = createRecordDeliveryOwner(key)
  const changes = createFinishChanges(1)
  const failure = new AbortController()
  const queue = createKeyedQueue<string>()
  const rows = new Map(records.map((entry) => [entry.frame.id, entry]))
  const delivered = new Set<string>()
  const events: Array<DeliveryEvent> = []
  owner.subscribe((event) => events.push(event))
  const adapter: DeliveryAdapter = {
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
      rows.delete(entry.frame.id)
      delivered.add(entry.frame.id)
    }),
    finish: vi.fn(async () => ({ kind: 'settled' as const })),
    finishRevision: () => changes.current(),
    waitForFinishChange: (revision, signal) => changes.wait(revision, signal),
    failureSignal: failure.signal,
  }
  const executor = createDeliveryExecutor({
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
  function request(protocol = 'chat', eligible = () => true) {
    executor.request(protocol, () =>
      records
        .filter((entry) => entry.frame.protocol === protocol)
        .map((entry) => ({ id: entry.frame.id, eligible })),
    )
  }
  const state = (id = 'one') => owner.status(id)?.lifecycle
  const notices = (change: DeliveryEvent['change'], id = 'one') =>
    events.filter((event) => event.change === change && event.id === id).length
  return { owner, changes, failure, queue, rows, adapter, executor, request, state, notices }
}
afterEach(() => vi.useRealTimers())

function stopped(scope: { key?: typeof key; ids?: Array<string>; generation?: number } = {}) {
  return new DeliveryAttemptStopped({
    key: scope.key ?? key,
    ids: scope.ids ?? ['one'],
    generation: scope.generation ?? 1,
  })
}

describe('delivery executor', () => {
  test('polling admitted work shares one observation while a handler hangs', async () => {
    const f = fixture()
    const release = defer<void>()
    vi.mocked(f.adapter.deliver).mockImplementationOnce(async (entry) => {
      await release.promise
      f.rows.delete(entry.frame.id)
      f.owner.completionCommitted({ key, ids: [entry.frame.id], writeVersion: 1 }, [])
    })
    f.request()
    await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 1)
    const scope = vi.spyOn(f.owner, 'scope')
    const observations = Array.from({ length: 100 }, () => f.executor.admitted())
    expect(scope).toHaveBeenCalledTimes(1)
    expect(new Set(observations).size).toBe(1)
    let completed = 0
    const joins = observations.map((observation) =>
      f.owner.join(observation).then(() => {
        completed++
      }),
    )
    expect(completed).toBe(0)
    release.resolve()
    await Promise.all(joins)
    expect(completed).toBe(100)
    const first = observations[0]
    if (!first) throw new Error('Missing observation')
    await f.executor.joinOwnership(first)
  })

  test('admitted polls exclude an attempt stopped while the same task runs another record', async () => {
    const f = fixture([record('x'), record('y')])
    const stopX = defer<void>()
    const releaseY = defer<void>()
    let eligibleX = true
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      if (entry.frame.id === 'x') {
        await stopX.promise
        throw stopped({ ids: ['x'] })
      }
      await releaseY.promise
      f.rows.delete(entry.frame.id)
      f.owner.completionCommitted({ key, ids: [entry.frame.id], writeVersion: 1 }, [])
    })
    const request = () =>
      f.executor.request('chat', () => [
        { id: 'x', eligible: () => eligibleX },
        { id: 'y', eligible: () => true },
      ])
    request()
    await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 1)
    const first = f.executor.admitted()
    let firstDone = false
    void f.owner.join(first).then(() => {
      firstDone = true
    })
    request()
    eligibleX = false
    stopX.resolve()
    await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 2)
    const second = f.executor.admitted()
    let secondDone = false
    void f.owner.join(second).then(() => {
      secondDone = true
    })
    releaseY.resolve()
    await f.executor.joinOwnership(second)
    await until(() => secondDone)
    expect(firstDone).toBe(false)
    expect(f.state('x')).toMatchObject({ kind: 'active', phase: 'pending', execution: 'ready' })
    expect(f.rows.has('x')).toBe(true)
    expect(f.state('y')?.kind).toBe('settled')
    // Release the old observation only after proving the new poll excludes dormant X.
    f.owner.removeCommitted({ key, ids: ['x'], writeVersion: 2, reason: 'removed' })
    await until(() => firstDone)
  })

  test('idle observation waits for admission when a task restarts in the joinRoots exit gap', async () => {
    const f = fixture([record('x'), record('y')])
    const releaseX = defer<void>()
    const releaseY = defer<void>()
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      await (entry.frame.id === 'x' ? releaseX.promise : releaseY.promise)
      f.rows.delete(entry.frame.id)
      f.owner.completionCommitted({ key, ids: [entry.frame.id], writeVersion: 1 }, [])
    })
    f.executor.request('chat', () => [{ id: 'x', eligible: () => true }])
    await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 1)
    let restarted = false
    let idleDone = false
    let idle: Promise<void> | undefined
    const all = Promise.all.bind(Promise)
    const allSpy = vi.spyOn(Promise, 'all').mockImplementationOnce((values) => {
      const result = all(values)
      // Queue after joinRoots' await continuation, before its caller's sealing .then.
      void result.then(() =>
        queueMicrotask(() => {
          f.executor.request('chat', () => [{ id: 'y', eligible: () => true }])
          idle = f.owner.join(f.executor.admitted()).then(() => {
            idleDone = true
          })
          restarted = true
        }),
      )
      return result
    })
    f.executor.admitted()
    allSpy.mockRestore()
    releaseX.resolve()
    await until(() => restarted && vi.mocked(f.adapter.deliver).mock.calls.length === 2)
    expect(idleDone).toBe(false)
    releaseY.resolve()
    await idle
    expect(idleDone).toBe(true)
    expect(f.state('y')?.kind).toBe('settled')
  })

  test('a stopped rolled-back attempt releases ownership without failure and can be delivered later', async () => {
    const f = fixture()
    let available = true
    vi.mocked(f.adapter.deliver).mockImplementationOnce(async () => {
      available = false
      throw stopped()
    })
    f.request('chat', () => available)
    await until(() => {
      const state = f.state()
      return state?.kind === 'active' && state.execution === 'ready'
    })
    await f.executor.joinTurn('chat')
    expect(f.state()).toMatchObject({ phase: 'pending', execution: 'ready', failure: null })
    expect(f.rows.size).toBe(1)
    expect(f.notices('stalled')).toBe(0)
    available = true
    f.request()
    await until(() => f.state()?.kind === 'settled')
    expect(f.notices('stalled')).toBe(0)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
  })

  test.each([
    {
      name: 'host-thrown matching stop on a live candidate',
      scope: {},
      available: true,
      nested: false,
    },
    { name: 'another record', scope: { ids: ['other'] }, available: false, nested: false },
    {
      name: 'another delivery generation',
      scope: { generation: 2 },
      available: false,
      nested: false,
    },
    {
      name: 'nested other-group transaction',
      scope: { key: { groupID: 'nested-group', incarnation: 1 } },
      available: false,
      nested: true,
    },
    {
      name: 'another incarnation',
      scope: { key: { groupID: 'group', incarnation: 2 } },
      available: false,
      nested: false,
    },
  ])(
    'a foreign or still-eligible stop is an ordinary failure: $name',
    async ({ scope, available, nested }) => {
      const f = fixture()
      let eligible = true
      const error = stopped(scope)
      const nestedCompletion: HandlerCompletion<GroupTransaction> = {
        key: scope.key ?? key,
        complete: async () => {},
        transact: async () => {
          throw error
        },
      }
      vi.mocked(f.adapter.deliver).mockImplementationOnce(async () => {
        eligible = available
        if (nested) await nestedCompletion.transact(['one'], async () => {})
        else throw error
      })
      f.request('chat', () => eligible)
      await f.executor.joinTurn('chat')
      expect(
        f.owner.failure()?.error,
        'foreign or eligible stop must be observable, never silently parked',
      ).toBe(error)
      expect(f.state()).toMatchObject({
        phase: 'dispatching',
        execution: 'backoff',
        failure: { error },
      })
      const observer = f.owner.scope(['one'], ['chat'])
      f.owner.seal(observer)
      await expect(f.owner.join(observer)).rejects.toBe(error)
      expect(f.notices('stalled')).toBe(1)
      eligible = true
      f.executor.retryNow('chat')
      f.request()
      await until(() => f.state()?.kind === 'settled')
      expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
    },
  )

  test('persistently failing protocol leaves another protocol progressing', async () => {
    const f = fixture([record('one', 'a'), record('two', 'b')])
    let broken = true
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      if (entry.frame.protocol === 'a' && broken) throw new Error('offline')
      f.rows.delete(entry.frame.id)
    })
    f.request('a')
    f.request('b')
    await until(() => f.state('two')?.kind === 'settled' && f.notices('stalled') === 1)
    await vi.advanceTimersByTimeAsync(300)
    expect(f.notices('stalled')).toBe(1)
    expect(f.state()).toMatchObject({
      phase: 'dispatching',
      execution: 'backoff',
      failure: { error: new Error('offline') },
    })
    broken = false
    await vi.advanceTimersByTimeAsync(400)
    await until(() => f.state()?.kind === 'settled')
    expect(f.notices('resumed')).toBe(1)
  })

  test('row removed and finishing fails without redelivery or successor overtaking', async () => {
    const f = fixture([record('one'), record('two')])
    let broken = true
    vi.mocked(f.adapter.finish).mockImplementation(async () => {
      if (broken) throw new Error('cursor')
      return { kind: 'settled' }
    })
    f.request()
    await until(() => f.notices('stalled') === 1)
    expect(f.rows.has('one')).toBe(false)
    expect(f.state()).toMatchObject({ phase: 'finishing', execution: 'backoff' })
    const successor = vi.fn()
    const competing = f.queue.run('chat', successor)
    await vi.advanceTimersByTimeAsync(300)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
    expect(successor).toHaveBeenCalledTimes(0)
    expect(f.notices('resumed')).toBe(0)
    broken = false
    await vi.advanceTimersByTimeAsync(400)
    await until(() => f.state('two')?.kind === 'settled')
    await competing
    expect(successor).toHaveBeenCalledTimes(1)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
    expect(f.notices('resumed')).toBe(1)
  })

  test('two failed health joins share one executor and recover without retryNow', async () => {
    const f = fixture()
    vi.mocked(f.adapter.deliver).mockRejectedValue(new Error('offline'))
    f.request()
    const scope = f.executor.admitted()
    await until(() => f.notices('stalled') === 1)
    await expect(f.owner.join(scope)).rejects.toThrow('offline')
    await expect(f.owner.join(scope)).rejects.toThrow('offline')
    let joined = false
    const ownership = f.executor.joinOwnership(scope).then(() => {
      joined = true
    })
    await until(() => f.state()?.kind === 'active')
    expect(joined).toBe(false)
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      f.rows.delete(entry.frame.id)
    })
    await vi.advanceTimersByTimeAsync(100)
    await ownership
    await f.owner.join(scope)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
    expect(f.notices('stalled')).toBe(1)
    expect(f.notices('resumed')).toBe(1)
  })

  test('read error is discovery-only after a record settles', async () => {
    const f = fixture()
    vi.mocked(f.adapter.deliver).mockRejectedValueOnce(new Error('handler'))
    f.request()
    await until(() => f.notices('stalled') === 1)
    await vi.advanceTimersByTimeAsync(100)
    await until(() => f.state()?.kind === 'settled')
    const failedAttempt = vi.spyOn(f.owner, 'attemptFailed')
    vi.mocked(f.adapter.snapshot).mockRejectedValueOnce(new Error('read'))
    f.request()
    await until(() => f.owner.snapshot().discovery.some((entry) => entry.failure !== null))
    expect(failedAttempt).toHaveBeenCalledTimes(0)
    expect(f.notices('updated')).toBe(0)
    expect(f.notices('stalled')).toBe(1)
    expect(f.notices('resumed')).toBe(1)
    await vi.advanceTimersByTimeAsync(100)
    await until(() => f.owner.snapshot().discovery.every((entry) => entry.failure === null))
  })

  test('version changes during claim wait withdraw dispatch', async () => {
    const f = fixture()
    const slot = f.queue.enter('chat')
    let eligible = true
    f.request('chat', () => eligible)
    eligible = false
    slot.release()
    await until(() => vi.mocked(f.adapter.snapshot).mock.calls.length === 1)
    await f.queue.run('chat', async () => {})
    expect(f.adapter.deliver).toHaveBeenCalledTimes(0)
    expect(f.state()).toMatchObject({ phase: 'pending', failure: null })
    eligible = true
    f.request()
    await until(() => f.state()?.kind === 'settled')
  })

  test('terminal failure joins a protected root before transfer detaches projections', async () => {
    const f = fixture()
    const root = defer<void>()
    vi.mocked(f.adapter.deliver).mockImplementation(() => root.promise)
    f.request()
    const scope = f.executor.admitted()
    await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 1)
    f.failure.abort(new Error('terminal'))
    await expect(f.owner.join(scope)).rejects.toThrow('terminal')
    const detach = vi.fn(async () => {})
    let joined = false
    const transfer = f.executor.transfer(scope, detach).then(() => {
      joined = true
    })
    await Promise.resolve()
    await Promise.resolve()
    expect(joined).toBe(false)
    expect(detach).toHaveBeenCalledTimes(0)
    root.resolve()
    await transfer
    expect(detach).toHaveBeenCalledTimes(1)
    expect(f.owner.snapshot().fatal?.error).toEqual(new Error('terminal'))
    expect(f.notices('resumed')).toBe(0)
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
  })

  test('deferred finishing observes a change before wait registration', async () => {
    const f = fixture([record('one'), record('two')])
    const gate = defer<void>()
    const waiting = vi.fn()
    f.adapter.waitForFinishChange = async (revision, signal) => {
      waiting()
      await gate.promise
      return f.changes.wait(revision, signal)
    }
    f.owner.register(record('one'))
    const failed = f.owner.beginDispatch('one', () => true)
    if (!failed) throw new Error('Missing attempt')
    f.owner.attemptFailed(failed, new Error('offline'), Date.now())
    vi.mocked(f.adapter.finish).mockImplementationOnce(async () => {
      const revision = f.adapter.finishRevision()
      return {
        kind: 'deferred',
        topicID: 'topic',
        after: null,
        target: 'one',
        reason: 'prefix-unproven',
        revision,
      }
    })
    const deliver = vi.mocked(f.adapter.deliver).getMockImplementation()
    if (!deliver) throw new Error('Missing handler')
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      if (entry.frame.id === 'two') expect(f.state()?.kind).toBe('settled')
      await deliver(entry)
    })
    f.request()
    await until(() => waiting.mock.calls.length === 1)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
    expect(f.notices('resumed')).toBe(0)
    const competitor = vi.fn()
    const turn = f.queue.run('chat', competitor)
    await vi.advanceTimersByTimeAsync(60000)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
    expect(f.adapter.finish).toHaveBeenCalledTimes(1)
    expect(competitor).toHaveBeenCalledTimes(0)
    f.changes.changed()
    gate.resolve()
    await turn
    await until(() => f.state()?.kind === 'settled')
    await until(() => f.state('two')?.kind === 'settled')
    expect(
      vi.mocked(f.adapter.finish).mock.calls.filter(([debt]) => debt.id === 'one'),
    ).toHaveLength(2)
    expect(
      vi.mocked(f.adapter.deliver).mock.calls.filter(([entry]) => entry.frame.id === 'one'),
    ).toHaveLength(1)
    expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
    expect(f.notices('resumed')).toBe(1)
  })

  test('terminal abort removes deferred wait and still joins another protected root', async () => {
    const f = fixture([record('one', 'a'), record('two', 'b')])
    const root = defer<void>()
    let waitSignal: AbortSignal | undefined
    const remove = vi.fn()
    f.adapter.waitForFinishChange = (revision, signal) => {
      waitSignal = signal
      const original = signal.removeEventListener.bind(signal)
      signal.removeEventListener = (
        type: string,
        listener: EventListenerOrEventListenerObject,
        options?: boolean | EventListenerOptions,
      ) => {
        remove(type, listener, options)
        original(type, listener, options)
      }
      return f.changes.wait(revision, signal)
    }
    vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
      if (entry.frame.protocol === 'b') await root.promise
      f.rows.delete(entry.frame.id)
    })
    vi.mocked(f.adapter.finish).mockImplementation(
      async (): Promise<FinishResult> => ({
        kind: 'deferred',
        topicID: 'topic',
        after: null,
        target: 'one',
        reason: 'prefix-unproven',
        revision: f.changes.current(),
      }),
    )
    f.request('a')
    f.request('b')
    const scope = f.executor.admitted()
    await until(() => waitSignal !== undefined)
    f.failure.abort('terminal')
    let joined = false
    const join = f.executor.joinOwnership(scope).then(() => {
      joined = true
    })
    await until(() => remove.mock.calls.length > 0)
    expect(waitSignal?.aborted).toBe(true)
    expect(joined).toBe(false)
    root.resolve()
    await join
  })
})

describe('finish changes', () => {
  test('atomic recheck catches publication during listener installation', async () => {
    const changes = createFinishChanges(2)
    const controller = new AbortController()
    const add = controller.signal.addEventListener.bind(controller.signal)
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    controller.signal.addEventListener = (
      type: string,
      listener: EventListenerOrEventListenerObject,
      options?: boolean | AddEventListenerOptions,
    ) => {
      changes.changed()
      add(type, listener, options)
    }
    await expect(changes.wait(changes.current(), controller.signal)).resolves.toEqual({
      generation: 2,
      version: 1,
    })
    expect(remove).toHaveBeenCalled()
  })
  test('immutable revisions, coalesced changes, generation refusal, close and abort cleanup', async () => {
    const changes = createFinishChanges(2)
    const initial = changes.current()
    expect(Object.isFrozen(initial)).toBe(true)
    const controller = new AbortController()
    const remove = vi.spyOn(controller.signal, 'removeEventListener')
    const waiting = changes.wait(initial, controller.signal)
    controller.abort('cancelled')
    await expect(waiting).rejects.toBe('cancelled')
    expect(remove).toHaveBeenCalledTimes(1)
    changes.changed()
    changes.changed()
    expect(initial.version).toBe(0)
    await expect(changes.wait(initial, new AbortController().signal)).resolves.toEqual({
      generation: 2,
      version: 2,
    })
    await expect(
      changes.wait({ generation: 1, version: 0 }, new AbortController().signal),
    ).rejects.toThrow('generation')
    const closed = changes.wait(changes.current(), new AbortController().signal)
    changes.close(undefined)
    await expect(closed).rejects.toBeUndefined()
    changes.changed()
    expect(changes.current().version).toBe(2)
    await expect(changes.wait(initial, new AbortController().signal)).rejects.toBeUndefined()
  })
})

test('local adapter serialises protocols and proves completion after resolution and authoritative read', async () => {
  const entry = record('one')
  let rows = [entry]
  const completed = defer<void>()
  const pending = { list: async () => rows } as PendingAppFrames
  const completion: HandlerCompletion<GroupTransaction> = {
    key,
    complete: vi.fn(async () => {
      await completed.promise
      rows = []
    }),
    transact: async () => {
      throw new Error('unused')
    },
  }
  const changes = createFinishChanges(7)
  const adapter = createLocalDeliveryAdapter({
    key,
    pending,
    completion,
    deliver: async () => {},
    finish: async () => ({ kind: 'settled' }),
    finishChanges: changes,
    writeVersion: () => 4,
  })
  const delivering = adapter.deliver(entry)
  await until(() => vi.mocked(completion.complete).mock.calls.length === 1)
  expect((await adapter.snapshot('chat', ['one'], 1)).absent).toEqual([])
  completed.resolve()
  await delivering
  expect(await adapter.snapshot('chat', ['one'], 2)).toMatchObject({
    read: 2,
    writeVersion: 4,
    absent: [{ id: 'one', outcome: 'delivered' }],
  })
  const gate = defer<void>()
  const first = adapter.claim('chat', () => gate.promise)
  const successor = vi.fn(async () => {})
  const second = adapter.claim('chat', successor)
  await adapter.claim('other', async () => {})
  expect(successor).toHaveBeenCalledTimes(0)
  gate.resolve()
  await first
  await second
  expect(successor).toHaveBeenCalledTimes(1)
  expect(adapter.finishRevision()).toEqual({ generation: 7, version: 0 })
  const wait = adapter.waitForFinishChange(changes.current(), new AbortController().signal)
  changes.changed()
  await expect(wait).resolves.toEqual({ generation: 7, version: 1 })
})

test('local finishing tags the revision captured before reading coverage', async () => {
  const changes = createFinishChanges(3)
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { list: async () => [] } as unknown as PendingAppFrames,
    completion: { key, complete: async () => {}, transact: async () => {} },
    deliver: async () => {},
    writeVersion: () => 1,
    finishChanges: changes,
    finish: async () => {
      changes.changed()
      return {
        kind: 'deferred',
        topicID: 'topic',
        after: null,
        target: 'one',
        reason: 'prefix-unproven',
        revision: changes.current(),
      }
    },
  })
  const entry = record('one')
  expect(
    await adapter.finish({
      key,
      id: 'one',
      topicID: 'topic',
      record: entry,
      coverage: [],
      sourceGeneration: null,
    }),
  ).toMatchObject({ revision: { generation: 3, version: 0 } })
})

test('retryNow wakes a dispatch backoff without waiting for its deadline', async () => {
  const f = fixture()
  vi.mocked(f.adapter.deliver).mockRejectedValueOnce(undefined)
  f.request()
  await until(() => f.notices('stalled') === 1)
  await until(() => vi.getTimerCount() > 0)
  f.executor.retryNow('chat')
  await until(() => f.state()?.kind === 'settled')
  expect(f.adapter.deliver).toHaveBeenCalledTimes(2)
  expect(f.notices('resumed')).toBe(1)
})

test('owner failure aborts a deferred wait without an adapter failure signal', async () => {
  const f = fixture()
  let signal: AbortSignal | undefined
  f.adapter.waitForFinishChange = (revision, value) => {
    signal = value
    return f.changes.wait(revision, value)
  }
  vi.mocked(f.adapter.finish).mockImplementation(async () => ({
    kind: 'deferred',
    topicID: 'topic',
    after: null,
    target: 'one',
    reason: 'prefix-unproven',
    revision: f.changes.current(),
  }))
  f.request()
  const scope = f.executor.admitted()
  await until(() => signal !== undefined)
  f.owner.fail(undefined)
  await until(() => signal?.aborted === true)
  await f.executor.joinOwnership(scope)
  expect(f.state()).toMatchObject({ phase: 'finishing' })
  expect(f.notices('resumed')).toBe(0)
})

test('successor selection reconciles records changed during finishing', async () => {
  const f = fixture([record('one'), record('two')])
  const gate = defer<void>()
  vi.mocked(f.adapter.finish).mockImplementationOnce(async () => {
    await gate.promise
    return { kind: 'settled' }
  })
  f.request()
  await until(() => vi.mocked(f.adapter.finish).mock.calls.length === 1)
  f.rows.delete('two')
  gate.resolve()
  await until(() => f.state('two')?.kind === 'settled')
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
  expect(f.notices('settled', 'two')).toBe(1)
})

test('deferred finishing preserves the revision from the coverage read', async () => {
  const f = fixture()
  vi.mocked(f.adapter.finish).mockImplementationOnce(async () => {
    const revision = f.changes.current()
    f.changes.changed()
    return {
      kind: 'deferred',
      topicID: 'topic',
      after: null,
      target: 'one',
      reason: 'prefix-unproven',
      revision,
    }
  })
  const wait = vi.spyOn(f.adapter, 'waitForFinishChange')
  f.request()
  await until(() => wait.mock.calls.length === 1)
  expect(wait.mock.calls[0]?.[0]).toEqual({ generation: 1, version: 0 })
  await until(() => f.state()?.kind === 'settled')
  expect(f.adapter.finish).toHaveBeenCalledTimes(2)
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
})

test('admitted scopes discover actual rows without inventing candidate obligations', async () => {
  const f = fixture()
  f.rows.clear()
  f.request()
  const scope = f.executor.admitted()
  await f.executor.joinOwnership(scope)
  let healthy = false
  const join = f.owner.join(scope).then(() => {
    healthy = true
  })
  await until(() => healthy)
  await join
  expect(f.adapter.deliver).toHaveBeenCalledTimes(0)
})

test('post-dispatch discovery failure never becomes record failure or redelivery', async () => {
  const f = fixture()
  const snapshot = f.adapter.snapshot
  let unreadable = true
  f.adapter.snapshot = async (protocol, known, read) => {
    if (vi.mocked(f.adapter.deliver).mock.calls.length > 0 && unreadable) {
      unreadable = false
      throw new Error('read after completion')
    }
    return snapshot(protocol, known, read)
  }
  f.request()
  await until(() => f.owner.snapshot().discovery.some((entry) => entry.failure !== null))
  expect(f.notices('stalled')).toBe(0)
  await vi.advanceTimersByTimeAsync(100)
  await until(() => f.state()?.kind === 'settled')
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
  expect(f.notices('resumed')).toBe(0)
})

test('completion then throw reports failure through final finishing settlement', async () => {
  const f = fixture()
  const delivered = vi.mocked(f.adapter.deliver).getMockImplementation()
  if (!delivered) throw new Error('Missing delivery implementation')
  vi.mocked(f.adapter.deliver).mockImplementationOnce(async (entry) => {
    await delivered(entry)
    throw new Error('after commit')
  })
  const finish = defer<void>()
  vi.mocked(f.adapter.finish).mockImplementationOnce(async () => {
    await finish.promise
    return { kind: 'settled' }
  })
  f.request()
  await until(() => vi.mocked(f.adapter.finish).mock.calls.length === 1)
  expect(f.notices('stalled')).toBe(1)
  expect(f.state()).toMatchObject({
    phase: 'finishing',
    failure: { error: new Error('after commit') },
  })
  expect(f.notices('resumed')).toBe(0)
  finish.resolve()
  await until(() => f.state()?.kind === 'settled')
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
  expect(f.notices('resumed')).toBe(1)
})

test('stale absence cannot settle a record changed during an authoritative read', async () => {
  const f = fixture()
  f.owner.register(record('one'))
  const reading = defer<void>()
  const gate = defer<void>()
  vi.mocked(f.adapter.snapshot).mockImplementationOnce(async (protocol, known, read) => {
    reading.resolve()
    await gate.promise
    return {
      protocol,
      read,
      writeVersion: 1,
      pending: [],
      absent: known.map((id) => ({ id, outcome: 'removed' as const })),
    }
  })
  f.request()
  const scope = f.executor.admitted()
  await reading.promise
  expect(f.owner.beginDispatch('one', () => true)).not.toBeNull()
  gate.resolve()
  await f.executor.joinOwnership(scope)
  expect(f.state()).toMatchObject({ kind: 'active', phase: 'dispatching', execution: 'running' })
  expect(f.adapter.deliver).toHaveBeenCalledTimes(0)
})

test('admitted joins exclude dormant and withdrawn rows and wait for admitted work', async () => {
  const f = fixture([record('one'), record('withdrawn'), record('dormant', 'untasked')])
  f.owner.register(record('dormant', 'untasked'))
  const root = defer<void>()
  const delivered = vi.mocked(f.adapter.deliver).getMockImplementation()
  if (!delivered) throw new Error('Missing handler')
  vi.mocked(f.adapter.deliver).mockImplementation(async (entry) => {
    await root.promise
    await delivered(entry)
  })
  f.executor.request('chat', () => [
    { id: 'one', eligible: () => true },
    { id: 'withdrawn', eligible: () => false },
  ])
  const before = f.executor.admitted()
  await until(() => vi.mocked(f.adapter.deliver).mock.calls.length === 1)
  const during = f.executor.admitted()
  let joined = false
  const join = f.owner.join(during).then(() => {
    joined = true
  })
  await Promise.resolve()
  expect(joined).toBe(false)
  root.resolve()
  await f.executor.joinOwnership(before)
  await until(() => joined)
  await join
  await f.owner.join(before)
  expect(f.state('withdrawn')).toMatchObject({ phase: 'pending' })
  expect(f.state('dormant')).toMatchObject({ phase: 'pending' })
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
})

test.each([false, true])(
  'committed local completion survives a failed subsequent read as finish debt, handler throws: %s',
  async (handlerThrows) => {
    vi.useFakeTimers()
    const owner = createRecordDeliveryOwner(key)
    let rows = [record('one')]
    let completed = false
    let failedRead = false
    const list = vi.fn(async () => {
      if (completed && !failedRead) {
        failedRead = true
        throw new Error('post-complete read')
      }
      return rows
    })
    const handlerError = new Error('handler after completion')
    const events: Array<DeliveryEvent> = []
    owner.subscribe((event) => events.push(event))
    const deliver = vi.fn(async () => {
      if (handlerThrows) {
        rows = []
        completed = true
        throw handlerError
      }
    })
    const finish = vi.fn(async (): Promise<FinishResult> => {
      throw new Error('cursor')
    })
    const adapter = createLocalDeliveryAdapter({
      key,
      pending: { list } as unknown as PendingAppFrames,
      completion: {
        key,
        complete: async () => {
          rows = []
          completed = true
        },
        transact: async () => {},
      },
      deliver,
      finish,
      finishChanges: createFinishChanges(1),
      writeVersion: () => 1,
    })
    const executor = createDeliveryExecutor({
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
    executor.request('chat', () => [{ id: 'one', eligible: () => true }])
    const scope = executor.admitted()
    await until(() => failedRead)
    await vi.advanceTimersByTimeAsync(100)
    expect(finish).toHaveBeenCalledTimes(1)
    if (handlerThrows)
      expect(events.find((event) => event.change === 'stalled')?.failure?.error).toBe(handlerError)
    expect(owner.snapshot().records[0]?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      execution: 'backoff',
    })
    expect(deliver).toHaveBeenCalledTimes(1)
    finish.mockResolvedValue({ kind: 'settled' })
    await vi.advanceTimersByTimeAsync(100)
    await executor.joinOwnership(scope)
    expect(owner.status('one')?.lifecycle).toEqual({
      kind: 'settled',
      outcome: 'delivered',
    })
    expect(finish).toHaveBeenCalledTimes(2)
  },
)

test('executor hot path never calls diagnostic snapshot even with settled history', async () => {
  const f = fixture()
  for (let index = 0; index < 50; index++) {
    const entry = record(`old-${index}`)
    f.owner.register(entry)
    f.owner.removeCommitted({ key, ids: [entry.frame.id], writeVersion: 1, reason: 'removed' })
  }
  const snapshot = vi.spyOn(f.owner, 'snapshot')
  f.request()
  const scope = f.executor.admitted()
  await f.executor.joinOwnership(scope)
  await f.owner.join(scope)
  expect(snapshot).toHaveBeenCalledTimes(0)
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
})

test('local snapshot captures a conservative version before its read', async () => {
  let version = 1
  const gate = defer<void>()
  const list = vi.fn(async () => {
    await gate.promise
    return []
  })
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { list } as unknown as PendingAppFrames,
    completion: { key, complete: async () => {}, transact: async () => {} },
    deliver: async () => {},
    finish: async () => ({ kind: 'settled' }),
    finishChanges: createFinishChanges(1),
    writeVersion: () => version,
  })
  const snapshot = adapter.snapshot('chat', [], 1)
  await until(() => list.mock.calls.length === 1)
  version = 2
  gate.resolve()
  expect((await snapshot).writeVersion).toBe(1)
})

test('local completion evidence is retired only after finishing settles', async () => {
  let rows = [record('one')]
  const finish = vi.fn(
    async (): Promise<FinishResult> => ({
      kind: 'deferred',
      topicID: 'topic',
      after: null,
      target: 'one',
      reason: 'prefix-unproven',
      revision: { generation: 1, version: 0 },
    }),
  )
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { list: async () => rows } as unknown as PendingAppFrames,
    completion: {
      key,
      complete: async () => {
        rows = []
      },
      transact: async () => {},
    },
    deliver: async () => {},
    finish,
    finishChanges: createFinishChanges(1),
    writeVersion: () => 1,
  })
  await adapter.deliver(record('one'))
  const debt = {
    key,
    id: 'one',
    topicID: 'topic',
    record: record('one'),
    coverage: [],
    sourceGeneration: null,
  }
  expect((await adapter.snapshot('chat', ['one'], 1)).absent[0]?.outcome).toBe('delivered')
  await adapter.finish(debt)
  expect((await adapter.snapshot('chat', ['one'], 2)).absent[0]?.outcome).toBe('delivered')
  finish.mockResolvedValue({ kind: 'settled' })
  await adapter.finish(debt)
  expect((await adapter.snapshot('chat', ['one'], 3)).absent[0]?.outcome).toBe('removed')
})

test('first candidate uses the initial authoritative read without a redundant read', async () => {
  const f = fixture()
  f.request('chat', () => false)
  await f.executor.joinOwnership(f.executor.admitted())
  expect(f.adapter.snapshot).toHaveBeenCalledTimes(1)
})

test('snapshot-derived completion proofs contain only the exact group key', async () => {
  const f = fixture()
  const committed = vi.spyOn(f.owner, 'completionCommitted')
  f.request()
  await f.executor.joinOwnership(f.executor.admitted())
  expect(committed.mock.calls[0]?.[0].key).toEqual(key)
})

test('unexpected executor errors fail the owner while ownership joins remain non-rejecting', async () => {
  const f = fixture()
  const error = new Error('unexpected owner query')
  vi.spyOn(f.owner, 'version').mockImplementationOnce(() => {
    throw error
  })
  f.request()
  const scope = f.executor.admitted()
  await expect(f.executor.joinOwnership(scope)).resolves.toBeUndefined()
  expect(f.owner.snapshot().fatal?.error).toBe(error)
})

test('unexpected scope sealing errors become terminal owner failure', async () => {
  const f = fixture()
  const error = new Error('unexpected scope seal')
  vi.spyOn(f.owner, 'seal').mockImplementationOnce(() => {
    throw error
  })
  f.request()
  const scope = f.executor.admitted()
  await f.executor.joinOwnership(scope)
  await until(() => f.owner.isFailed())
  expect(f.owner.snapshot().fatal?.error).toBe(error)
})

test('candidates cannot dispatch another protocol through the wrong claim', async () => {
  const f = fixture([record('one'), record('outside', 'other')])
  f.owner.register(record('outside', 'other'))
  f.executor.request('chat', () => [{ id: 'outside', eligible: () => true }])
  await until(() => vi.mocked(f.adapter.snapshot).mock.calls.length > 0)
  await f.queue.run('chat', async () => {})
  expect(f.adapter.deliver).toHaveBeenCalledTimes(0)
  expect(f.state('outside')).toMatchObject({ phase: 'pending' })
})

test.each([undefined, null, new Error('coverage after commit')])(
  'completion that commits then rejects retains finish debt: %s',
  async (rejection) => {
    const owner = createRecordDeliveryOwner(key)
    let rows = [record('one')]
    const complete = vi.fn(async () => {
      rows = []
      if (complete.mock.calls.length === 1) throw rejection
    })
    const deliver = vi.fn(async () => {})
    const gate = defer<void>()
    const finish = vi.fn(async (): Promise<FinishResult> => {
      await gate.promise
      return { kind: 'settled' }
    })
    const adapter = createLocalDeliveryAdapter({
      key,
      pending: { list: async () => rows } as unknown as PendingAppFrames,
      completion: { key, complete, transact: async () => {} },
      deliver,
      finish,
      finishChanges: createFinishChanges(1),
      writeVersion: () => 1,
    })
    const executor = createDeliveryExecutor({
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
    executor.request('chat', () => [{ id: 'one', eligible: () => true }])
    const scope = executor.admitted()
    await until(
      () => finish.mock.calls.length > 0 || owner.status('one')?.lifecycle.kind === 'settled',
    )
    expect(finish).toHaveBeenCalledTimes(1)
    expect(owner.status('one')?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      failure: { error: rejection },
    })
    expect(complete).toHaveBeenCalledTimes(2)
    expect(deliver).toHaveBeenCalledTimes(1)
    gate.resolve()
    await executor.joinOwnership(scope)
    expect(owner.status('one')?.lifecycle).toEqual({ kind: 'settled', outcome: 'delivered' })
    expect(finish).toHaveBeenCalledTimes(1)
  },
)

test('same-iteration finishing requires a fresh read before candidate dispatch', async () => {
  const f = fixture([record('one'), record('two')])
  const snapshot = vi.mocked(f.adapter.snapshot).getMockImplementation()
  if (!snapshot) throw new Error('Missing snapshot')
  vi.mocked(f.adapter.snapshot).mockImplementation(async (protocol, known, read) => {
    if (vi.mocked(f.adapter.snapshot).mock.calls.length === 2) {
      f.rows.delete('one')
      return {
        ...(await snapshot(protocol, known, read)),
        absent: [{ id: 'one', outcome: 'delivered' }],
      }
    }
    return snapshot(protocol, known, read)
  })
  const gate = defer<void>()
  vi.mocked(f.adapter.finish).mockImplementationOnce(async () => {
    await gate.promise
    return { kind: 'settled' }
  })
  let selected = false
  f.executor.request('chat', () => {
    if (!selected) {
      selected = true
      f.owner.register(record('new-version', 'other'))
    }
    return [{ id: 'two', eligible: () => true }]
  })
  const scope = f.executor.admitted()
  await until(() => vi.mocked(f.adapter.finish).mock.calls.length === 1)
  f.rows.delete('two')
  gate.resolve()
  await f.executor.joinOwnership(scope)
  expect(f.adapter.deliver).toHaveBeenCalledTimes(0)
  expect(f.state()).toEqual({ kind: 'settled', outcome: 'delivered' })
  expect(f.state('two')).toEqual({ kind: 'settled', outcome: 'removed' })
})

test('orphaned completion checks retire without discarding another protocol check', async () => {
  const complete = vi.fn(async () => {})
  const adapter = createLocalDeliveryAdapter({
    key,
    pending: { list: async () => [] } as unknown as PendingAppFrames,
    completion: { key, complete, transact: async () => {} },
    deliver: async () => {
      throw new Error('handler')
    },
    finish: async () => ({ kind: 'settled' }),
    finishChanges: createFinishChanges(1),
    writeVersion: () => 1,
  })
  await expect(adapter.deliver(record('one'))).rejects.toThrow('handler')
  await expect(adapter.deliver(record('two', 'other'))).rejects.toThrow('handler')
  await adapter.snapshot('chat', [], 0)
  expect((await adapter.snapshot('chat', ['one'], 1)).absent).toEqual([
    { id: 'one', outcome: 'removed' },
  ])
  expect(complete).toHaveBeenCalledTimes(0)
  expect((await adapter.snapshot('other', ['two'], 2)).absent).toEqual([
    { id: 'two', outcome: 'delivered' },
  ])
  expect(complete).toHaveBeenCalledTimes(1)
})

test('an impossible concurrent finishing admission fails the owner instead of spinning', async () => {
  const f = fixture()
  const entry = record('one')
  f.owner.register(entry)
  f.owner.completionCommitted({ key, ids: ['one'], writeVersion: 1 }, [
    { key, id: 'one', topicID: 'topic', record: entry, coverage: [], sourceGeneration: null },
  ])
  expect(f.owner.beginFinish('one')).not.toBeNull()
  f.request()
  try {
    await until(() => f.owner.isFailed())
    expect(f.owner.snapshot().fatal?.error).toMatchObject({
      message: 'Finishing admission is already owned within the protocol claim',
    })
  } finally {
    f.failure.abort(new Error('test complete'))
  }
})

test('a finishing entry settled after the protocol scan does not fail its owner', async () => {
  const entries = [record('one'), record('two')]
  const f = fixture(entries)
  for (const entry of entries) f.owner.register(entry)
  f.rows.clear()
  f.owner.completionCommitted(
    { key, ids: ['one', 'two'], writeVersion: 1 },
    entries.map((entry) => ({
      key,
      id: entry.frame.id,
      topicID: 'topic',
      record: entry,
      coverage: [],
      sourceGeneration: null,
    })),
  )
  const entered = defer<void>()
  const gate = defer<void>()
  vi.mocked(f.adapter.finish).mockImplementation(async (debt) => {
    if (debt.id === 'one') {
      entered.resolve()
      await gate.promise
    }
    return { kind: 'settled' }
  })
  f.request()
  await entered.promise
  const other = f.owner.beginFinish('two')
  if (!other) throw new Error('Missing second finishing token')
  f.owner.finishSucceeded(other)
  const scope = f.executor.admitted()
  gate.resolve()
  await f.executor.joinOwnership(scope)
  try {
    expect(f.owner.isFailed()).toBe(false)
  } finally {
    f.failure.abort(new Error('test complete'))
  }
})

test('a bounded optimistic snapshot retry waits without publishing a provider failure', async () => {
  const f = fixture()
  vi.mocked(f.adapter.snapshot).mockRejectedValueOnce(new DeliverySnapshotPending())
  f.request()
  await vi.advanceTimersByTimeAsync(0)
  const scope = f.executor.admitted()
  let settled = false
  const joining = f.owner.join(scope).then(() => {
    settled = true
  })
  expect(f.owner.snapshot().discovery).toEqual([])
  expect(f.adapter.deliver).not.toHaveBeenCalled()
  expect(settled).toBe(false)
  await vi.advanceTimersByTimeAsync(100)
  await joining
  expect(f.adapter.deliver).toHaveBeenCalledTimes(1)
  expect(settled).toBe(true)
})

test('a withdrawn local projection ends its backoff without another provider read', async () => {
  const f = fixture()
  let active = true
  f.adapter.isActive = () => active
  const failure = new Error('source body failed before disposal')
  vi.mocked(f.adapter.deliver).mockRejectedValue(failure)
  try {
    f.request()
    await vi.waitFor(() => expect(f.state()).toMatchObject({ execution: 'backoff' }))
    const reads = vi.mocked(f.adapter.snapshot).mock.calls.length
    active = false
    let joined = false
    const ownership = f.executor.joinOwnership(f.executor.admitted()).then(() => {
      joined = true
    })
    await vi.advanceTimersByTimeAsync(100)
    expect(
      f.adapter.snapshot,
      'withdrawal must prevent another provider admission',
    ).toHaveBeenCalledTimes(reads)
    await vi.waitFor(() => expect(joined).toBe(true))
    await ownership
    expect(f.state()).toMatchObject({ kind: 'active', failure: { error: failure } })
    expect(f.rows.has('one')).toBe(true)
  } finally {
    f.failure.abort(new Error('witness ended'))
  }
})

test('r1 steady retry requests yield the protocol claim after one expedited readmission', async () => {
  const f = fixture()
  const release = defer<void>()
  const releaseCompetitor = defer<void>()
  const thirdEntered = defer<void>()
  const order: Array<string> = []
  let competitor: Promise<void> | undefined
  let callsAtAdmission = 0
  let calls = 0
  vi.mocked(f.adapter.deliver).mockImplementation(async () => {
    calls++
    order.push(`call-${calls}`)
    competitor ??= f.queue.run('chat', async () => {
      callsAtAdmission = calls
      order.push('competitor')
      await releaseCompetitor.promise
    })
    f.executor.retryNow('chat')
    if (calls >= 3) {
      thirdEntered.resolve()
      await release.promise
    }
    throw new Error('persistent handler failure')
  })
  try {
    f.request()
    const turn = f.executor.joinTurn('chat')
    await vi.waitFor(() =>
      expect(callsAtAdmission, 'steady traffic must release admission ownership').toBeGreaterThan(
        0,
      ),
    )
    expect(callsAtAdmission).toBe(2)
    await turn
    expect(
      vi.getTimerCount(),
      'an expedited request must survive claim release without a backoff timer',
    ).toBe(0)
    releaseCompetitor.resolve()
    await thirdEntered.promise
    expect(order.slice(0, 4)).toEqual(['call-1', 'call-2', 'competitor', 'call-3'])
  } finally {
    f.failure.abort(new Error('shutdown'))
    release.resolve()
    releaseCompetitor.resolve()
    await competitor
    await f.executor.joinOwnership(f.executor.admitted())
  }
})

test.each([new Error('provider offline'), new DeliverySnapshotPending()])(
  'r3 retryNow cannot bypass persistent discovery backoff: %s',
  async (error) => {
    const f = fixture()
    const release = defer<void>()
    const snapshot = vi.mocked(f.adapter.snapshot)
    snapshot.mockImplementation(async () => {
      // Bound a broken implementation without letting a hot loop starve the assertion.
      if (snapshot.mock.calls.length >= 8) await release.promise
      throw error
    })
    try {
      f.request()
      f.executor.retryNow('chat')
      await f.executor.joinTurn('chat')
      expect(vi.getTimerCount(), 'discovery rejection must install its backoff timer').toBe(1)
      expect(snapshot).toHaveBeenCalledTimes(1)
      f.executor.retryNow('chat')
      await vi.advanceTimersByTimeAsync(0)
      expect(snapshot, 'retryNow must not spend the discovery delay early').toHaveBeenCalledTimes(1)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(99)
      expect(snapshot).toHaveBeenCalledTimes(1)
      await vi.advanceTimersByTimeAsync(1)
      expect(snapshot).toHaveBeenCalledTimes(2)
      expect(vi.getTimerCount()).toBe(1)
      await vi.advanceTimersByTimeAsync(199)
      expect(snapshot).toHaveBeenCalledTimes(2)
      await vi.advanceTimersByTimeAsync(1)
      expect(snapshot).toHaveBeenCalledTimes(3)
    } finally {
      f.failure.abort(new Error('witness ended'))
      release.resolve()
      await f.executor.joinOwnership(f.executor.admitted())
    }
  },
)

test('r3 new finishing debt interrupts discovery once without spinning on the same proof', async () => {
  const saved = record('one')
  const f = fixture([saved])
  const release = defer<void>()
  const snapshot = vi.mocked(f.adapter.snapshot)
  f.owner.register(saved)
  snapshot.mockImplementation(async () => {
    if (snapshot.mock.calls.length >= 8) await release.promise
    throw new Error('provider remains offline')
  })
  try {
    f.request()
    await f.executor.joinTurn('chat')
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    f.owner.completionCommitted({ key, ids: ['one'], writeVersion: f.owner.version() }, [
      {
        key,
        id: 'one',
        topicID: saved.frame.topicID,
        record: saved,
        coverage: [],
        sourceGeneration: null,
      },
    ])
    f.executor.request('chat', () => [])
    f.executor.retryNow('chat')
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot, 'a new finishing proof must receive an immediate turn').toHaveBeenCalledTimes(
      2,
    )
    expect(vi.getTimerCount(), 'the same debt must not defeat a failed read backoff').toBe(1)
    await vi.advanceTimersByTimeAsync(199)
    expect(snapshot).toHaveBeenCalledTimes(2)
    await vi.advanceTimersByTimeAsync(1)
    expect(snapshot).toHaveBeenCalledTimes(3)
  } finally {
    f.failure.abort(new Error('witness ended'))
    release.resolve()
    await f.executor.joinOwnership(f.executor.admitted())
  }
})

test('r3 switching to stored retry policy shortens discovery backoff without bypassing it', async () => {
  const f = fixture()
  let policy = { initialMs: 1000, maxMs: 60000 }
  f.adapter.dispatchRetry = () => policy
  const snapshot = vi.mocked(f.adapter.snapshot).mockRejectedValue(new DeliverySnapshotPending())
  try {
    f.request()
    await f.executor.joinTurn('chat')
    expect(snapshot).toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    policy = { initialMs: 100, maxMs: 15000 }
    f.executor.retryNow('chat')
    await vi.advanceTimersByTimeAsync(0)
    expect(snapshot, 'a policy change still requires a discovery delay').toHaveBeenCalledTimes(1)
    expect(vi.getTimerCount()).toBe(1)
    await vi.advanceTimersByTimeAsync(99)
    expect(snapshot).toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    expect(
      snapshot,
      'stored handoff must use its current bounded retry policy',
    ).toHaveBeenCalledTimes(2)
  } finally {
    f.failure.abort(new Error('witness ended'))
    await f.executor.joinOwnership(f.executor.admitted())
  }
})

test.each([false, true])(
  'admission shutdown preserves health and joins only protected work: %s',
  async (protectedRoot) => {
    const f = fixture()
    const error = new Error('persistent dispatch failure')
    const gate = defer<void>()
    const entered = defer<void>()
    vi.mocked(f.adapter.deliver).mockImplementation(async () => {
      if (protectedRoot) {
        entered.resolve()
        await gate.promise
      }
      throw error
    })
    const fail = vi.spyOn(f.owner, 'fail')
    try {
      f.request()
      if (protectedRoot) await entered.promise
      else await f.executor.joinTurn('chat')
      f.executor.stopAdmission()
      const scope = f.executor.admitted()
      let joined = false
      const ownership = f.executor.joinOwnership(scope).then(() => {
        joined = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(joined, 'a started protected root must keep shutdown pending').toBe(!protectedRoot)
      gate.resolve()
      await ownership
      expect(fail, 'shutdown must preserve the owner lifetime').not.toHaveBeenCalled()
      expect(f.owner.isFailed()).toBe(false)
      expect(f.owner.failure()?.error, 'shutdown must retain dispatch health').toBe(error)
      await expect(f.owner.join(scope)).rejects.toBe(error)
      const detached = vi.fn(async () => {})
      await f.executor.transfer(scope, detached)
      expect(detached).toHaveBeenCalledOnce()
      f.request()
      f.executor.retryNow()
      await vi.advanceTimersByTimeAsync(60_000)
      expect(
        f.adapter.deliver,
        'shutdown must prevent every subsequent retry',
      ).toHaveBeenCalledTimes(1)
      expect(f.rows.has('one')).toBe(true)
    } finally {
      gate.resolve()
      f.failure.abort(new Error('witness ended'))
    }
  },
)

test('terminal scope covers dormant untasked and withdrawn rows while admitted scope excludes them', async () => {
  const live = record('one')
  const withdrawn = record('withdrawn')
  const dormant = record('dormant', 'untasked')
  const f = fixture([live, withdrawn, dormant])
  f.owner.register(withdrawn)
  f.owner.register(dormant)
  const snapshot = vi.spyOn(f.owner, 'snapshot')
  const gate = defer<void>()
  const deliver = vi.mocked(f.adapter.deliver)
  const original = deliver.getMockImplementation()
  if (!original) throw new Error('Missing dispatch implementation')
  deliver.mockImplementation(async (entry) => {
    await gate.promise
    await original(entry)
  })
  try {
    f.request('chat', () => false)
    await f.executor.joinTurn('chat')
    f.executor.request('chat', () => [{ id: live.frame.id, eligible: () => true }])
    await until(() => deliver.mock.calls.length === 1)
    const admitted = f.executor.admitted()
    const terminal = f.executor.terminalDrain()
    expect(snapshot, 'terminal collection must use metadata queries').not.toHaveBeenCalled()
    let drained = false
    const draining = f.owner.join(terminal).then(() => {
      drained = true
    })
    void draining.catch(() => {})
    let admittedSettled = false
    const joining = f.owner.join(admitted).then(() => {
      admittedSettled = true
    })
    void joining.catch(() => {})
    gate.resolve()
    await vi.waitFor(() =>
      expect(admittedSettled, 'admitted scope excludes dormant rows').toBe(true),
    )
    await joining
    expect(drained, 'both dormant rows belong to terminal drain').toBe(false)
    f.owner.removeCommitted({ key, ids: [withdrawn.frame.id], writeVersion: 2, reason: 'removed' })
    await vi.advanceTimersByTimeAsync(0)
    expect(drained, 'untasked dormant row still belongs to terminal drain').toBe(false)
    f.owner.completionCommitted({ key, ids: [dormant.frame.id], writeVersion: 3 }, [])
    await draining
    expect(drained).toBe(true)
    expect(deliver).toHaveBeenCalledTimes(1)
  } finally {
    gate.resolve()
    f.failure.abort(new Error('witness ended'))
  }
})

test('registry transfer detaches peer callbacks while finish debt remains retryable', async () => {
  const f = fixture()
  const error = new Error('cursor unavailable')
  vi.mocked(f.adapter.finish).mockRejectedValue(error)
  f.request()
  await until(() => f.owner.failure()?.error === error)
  const scope = f.executor.admitted()
  const detached = vi.fn(async () => {})
  const transferring = f.executor.transfer(scope, detached)
  await vi.advanceTimersByTimeAsync(0)
  expect(
    detached,
    'transfer must withdraw callbacks without awaiting retry lifetime',
  ).toHaveBeenCalledOnce()
  await transferring
  expect(f.owner.finishDebt('one')?.id).toBe('one')
  expect(f.owner.isFailed()).toBe(false)
  vi.mocked(f.adapter.finish).mockResolvedValue({ kind: 'settled' })
  await vi.advanceTimersByTimeAsync(100)
  await f.owner.join(scope)
})

test.each([false, true])(
  'admission shutdown preserves finishing debt across a protected root: %s',
  async (protectedRoot) => {
    const f = fixture()
    const error = new Error('finish unavailable')
    const entered = defer<void>()
    const gate = defer<void>()
    const finish = vi.mocked(f.adapter.finish).mockImplementation(async () => {
      if (protectedRoot && finish.mock.calls.length === 2) {
        entered.resolve()
        await gate.promise
      }
      throw error
    })
    try {
      f.request()
      await until(() => f.owner.failure()?.error === error)
      if (protectedRoot) {
        await vi.advanceTimersByTimeAsync(100)
        await entered.promise
      }
      f.executor.stopAdmission()
      const scope = f.executor.admitted()
      const before = f.owner.finishDebt('one')
      expect(before?.id).toBe('one')
      let joined = false
      const joining = f.executor.joinOwnership(scope).then(() => {
        joined = true
      })
      await vi.advanceTimersByTimeAsync(0)
      expect(joined, 'only a started protected finish call can hold shutdown').toBe(!protectedRoot)
      expect(f.owner.failure()?.error).toBe(error)
      gate.resolve()
      await joining
      expect(f.owner.finishDebt('one')).toEqual(before)
      expect(f.owner.isFailed()).toBe(false)
      await expect(f.owner.join(scope)).rejects.toBe(error)
      await vi.advanceTimersByTimeAsync(60_000)
      expect(finish).toHaveBeenCalledTimes(protectedRoot ? 2 : 1)
      expect(f.adapter.deliver).toHaveBeenCalledOnce()
    } finally {
      gate.resolve()
      f.failure.abort(new Error('witness ended'))
    }
  },
)

test('a never-settling protected finish keeps ownership and transfer pending while health rejects', async () => {
  const f = fixture()
  const error = new Error('finish failed before the protected root')
  const never = new Promise<FinishResult>(() => {})
  const finish = vi
    .mocked(f.adapter.finish)
    .mockRejectedValueOnce(error)
    .mockImplementation(() => never)
  try {
    f.request()
    await until(() => f.owner.failure()?.error === error)
    await vi.advanceTimersByTimeAsync(100)
    expect(finish).toHaveBeenCalledTimes(2)
    const scope = f.executor.admitted()
    f.executor.stopAdmission()
    await expect(f.owner.join(scope)).rejects.toBe(error)
    const detached = vi.fn(async () => {})
    let settled = false
    void Promise.all([f.executor.joinOwnership(scope), f.executor.transfer(scope, detached)]).then(
      () => {
        settled = true
      },
      () => {
        settled = true
      },
    )
    await vi.advanceTimersByTimeAsync(60_000)
    expect(settled, 'terminal health cannot release a never-settling protected call').toBe(false)
    expect(detached).not.toHaveBeenCalled()
    expect(f.owner.isFailed()).toBe(false)
    expect(f.owner.finishDebt('one')?.id).toBe('one')
    expect(vi.getTimerCount(), 'shutdown must leave no retry or polling timer').toBe(0)
    await expect(f.owner.join(scope)).rejects.toBe(error)
  } finally {
    f.failure.abort(new Error('witness ended'))
  }
})

test.each([false, true])(
  'stopped deferred finishing releases its attempt for recovery: protected=%s',
  async (protectedRoot) => {
    const f = fixture()
    const error = new Error('finish failed before coverage deferred')
    const entered = defer<void>()
    const gate = defer<void>()
    const finish = vi
      .mocked(f.adapter.finish)
      .mockRejectedValueOnce(error)
      .mockImplementation(async () => {
        entered.resolve()
        if (protectedRoot) await gate.promise
        return {
          kind: 'deferred',
          topicID: 'topic',
          after: null,
          target: 'one',
          reason: 'prefix-unproven',
          revision: f.changes.current(),
        }
      })
    const waiting = vi.spyOn(f.adapter, 'waitForFinishChange')
    let recovery: ReturnType<typeof createDeliveryExecutor> | undefined
    try {
      f.request()
      await until(() => f.owner.failure()?.error === error)
      await vi.advanceTimersByTimeAsync(100)
      await entered.promise
      if (!protectedRoot) await until(() => waiting.mock.calls.length === 1)
      const scope = f.executor.terminalDrain()
      const before = f.owner.status('one')?.lifecycle
      expect(before).toMatchObject({ phase: 'finishing', execution: 'running', failure: { error } })
      const debt = f.owner.finishDebt('one')
      f.executor.stopAdmission()
      gate.resolve()
      await f.executor.joinOwnership(f.executor.admitted())
      expect(
        f.owner.status('one')?.lifecycle,
        'admission stop must release a deferred finishing token',
      ).toEqual({ ...before, execution: 'ready' })
      expect(f.owner.finishDebt('one')).toEqual(debt)
      expect(f.owner.isFailed()).toBe(false)
      await expect(f.owner.join(scope)).rejects.toBe(error)
      finish.mockResolvedValue({ kind: 'settled' })
      recovery = createDeliveryExecutor({
        owner: f.owner,
        adapter: f.adapter,
        now: Date.now,
        retry: {
          dispatchInitialMs: 100,
          dispatchMaxMs: 15000,
          finishInitialMs: 100,
          finishMaxMs: 15000,
        },
      })
      recovery.request('chat', () => [])
      await until(() => f.owner.isSettled('one'))
      await expect(f.owner.join(scope)).resolves.toBeUndefined()
    } finally {
      gate.resolve()
      recovery?.stopAdmission()
      f.failure.abort(new Error('witness ended'))
    }
  },
)
