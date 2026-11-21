import {
  type AppCompletionCoverage,
  bindAppCompletionCoverage,
  type FinishDebt,
  openedDeliveryBinding,
} from '@kumiai/rpc'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { handlerCompletionForEntry } from '../src/handler-completion.js'
import { bindRegistryOpenedDelivery, prepareStoredOpened } from '../src/opened-delivery.js'
import {
  createRegistryOpenedBinding,
  DeliveryGenerationRetiredError,
  type DeliveryProjection,
  publishRegistryOpenedBindings,
  reconstructFinishCoverage,
  registryDeliveryAdapter,
  registryDeliveryForEntry,
  registryDeliverySlot,
  replaceRegistryDeliveryForEntry,
  withRegistryProtocolClaim,
} from '../src/record-delivery-adapter.js'
import { completionFixture, orderedCoverage } from './fixtures/handler-completion.js'
import { createAsyncLocalOwnershipContext } from './fixtures/ownership-context.js'

async function setup() {
  const f = await completionFixture('double', true)
  const binding = {}
  const controller = new AbortController()
  const capability = { ...f.capability, failureSignal: controller.signal }
  const context = createAsyncLocalOwnershipContext()
  const delivery = registryDeliveryForEntry({ ...f, binding, capability })
  const pending = { ...createPendingDrainDouble(), list: f.pending, complete: async () => {} }
  bindRegistryOpenedDelivery({ ...f, binding, capability, pending })
  const legacy = openedDeliveryBinding(pending)
  if (!legacy) throw new Error('Missing binding')
  const detach = legacy.attach(context, {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {},
  })
  const record = f.record('five', '005')
  const coverage: AppCompletionCoverage = {
    key: f.key,
    topicID: 'chat',
    generation: 43,
    previous: '001',
    through: '005',
    prefix: [{ frame: record.frame, state: 'completed' }],
  }
  const debt: FinishDebt = {
    key: f.key,
    id: record.frame.id,
    topicID: 'chat',
    record,
    coverage: [coverage],
    sourceGeneration: delivery.generation,
  }
  const cursor = async (position: string) =>
    capability.run(
      { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
      async (stores) => stores.incarnation(1).cursor.save('chat', position),
    )
  const done = async () => {
    await f.plant([record])
    await handlerCompletionForEntry({ ...f, binding, capability }).complete([debt.id])
  }
  return {
    ...f,
    binding,
    capability,
    controller,
    context,
    delivery,
    legacy,
    detach,
    pending,
    record,
    coverage,
    debt,
    cursor,
    done,
  }
}

function projection(f: Awaited<ReturnType<typeof setup>>) {
  const listeners = new Set<() => void>()
  let captures: Array<AppCompletionCoverage> = []
  let current = true
  const source: DeliveryProjection = {
    generation: f.delivery.generation,
    coverage: {
      capture: () => structuredClone(captures),
      current: () => current,
      committed: vi.fn(),
    },
    subscribeFinishChanges(listener) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    committed: vi.fn(async () => {}),
    joinStarted: vi.fn(async () => {}),
    revoke: vi.fn(() => {
      current = false
    }),
  }
  return {
    source,
    publish(value: Array<AppCompletionCoverage>) {
      captures = value
      for (const fn of listeners) fn()
    },
    notify() {
      for (const fn of listeners) fn()
    },
  }
}

test('durable cursor covers every target before finishing is satisfied', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('005')
  expect(await reconstructFinishCoverage({ ...f, captures: [], current: () => false })).toEqual({
    kind: 'satisfied',
    writeVersion: f.capability.writeVersion(f.key.groupID),
  })
})

test('a current witnessed prefix with exact terminal evidence is ready', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  expect(
    await reconstructFinishCoverage({ ...f, captures: [f.coverage], current: () => true }),
  ).toEqual({
    kind: 'ready',
    coverage: [f.coverage],
    writeVersion: f.capability.writeVersion(f.key.groupID),
  })
})

test('missing intervening proof defers at the actual cursor without resuming', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  f.delivery.activate()
  f.delivery.committed(
    { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
    [f.debt],
  )
  const resume = vi.fn()
  f.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resume()
  })
  const result = await reconstructFinishCoverage({ ...f, captures: [], current: () => false })
  const topicID = f.debt.topicID
  expect(result).toEqual({
    kind: 'deferred',
    topicID,
    after: '001',
    target: '005',
    reason: 'prefix-unproven',
  })
  expect(await f.capability.read(f.key.groupID, (r) => r.appCursor(1, topicID))).toBe('001')
  expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toMatchObject({
    kind: 'active',
    phase: 'finishing',
  })
  expect(resume).toHaveBeenCalledTimes(0)
})

test('absence cannot bridge an unknown prefix or a revoked capture', async () => {
  const f = await setup()
  await f.cursor('001')
  for (const current of [() => true, () => false]) {
    expect(
      await reconstructFinishCoverage({
        ...f,
        captures: [{ ...f.coverage, prefix: [{ frame: f.record.frame, state: 'pending' }] }],
        current,
      }),
    ).toMatchObject({ kind: 'deferred', after: '001' })
  }
  await f.done()
  expect(
    await reconstructFinishCoverage({ ...f, captures: [f.coverage], current: () => false }),
  ).toMatchObject({ kind: 'deferred' })
})

test('inactive canonical completion publishes no owner state; active proof precedes a throwing projection', async () => {
  const f = await setup()
  await f.plant([f.record])
  const completion = handlerCompletionForEntry(f)
  await completion.complete([f.debt.id])
  expect(f.delivery.owner.status(f.debt.id)).toBeUndefined()
  const next = { ...f.record, frame: { ...f.record.frame, id: 'next' } }
  await f.plant([next])
  f.delivery.activate()
  const failure = new Error('projection failed')
  bindAppCompletionCoverage(completion, {
    capture: () => [],
    current: () => true,
    committed() {
      expect(f.delivery.owner.status('next')?.lifecycle).toMatchObject({ phase: 'finishing' })
      throw failure
    },
  })
  // Empty captures receive no projection callback; use the saved record's witnessed prefix.
  bindAppCompletionCoverage(completion, {
    capture: () => [
      { ...f.coverage, previous: null, prefix: [{ frame: next.frame, state: 'pending' }] },
    ],
    current: () => true,
    committed() {
      expect(f.delivery.owner.status('next')?.lifecycle).toMatchObject({ phase: 'finishing' })
      throw failure
    },
  })
  await expect(completion.complete(['next'])).rejects.toBe(failure)
  expect(await f.pending.list()).toEqual([])
})

test('a rolled back root emits no canonical proof', async () => {
  const f = await setup()
  await f.plant([f.record])
  f.delivery.activate()
  const completion = handlerCompletionForEntry(f)
  await expect(
    completion.transact([f.debt.id], async () => {
      throw new Error('rollback')
    }),
  ).rejects.toThrow('rollback')
  expect(f.delivery.owner.status(f.debt.id)).toBeUndefined()
  expect(await f.pending.list()).toHaveLength(1)
})

test.each(['projection', 'cursor'] as const)(
  'a %s revision between deferred read and wait retains the claim and settles once',
  async (route) => {
    const f = await setup()
    await f.done()
    await f.cursor('001')
    f.delivery.activate()
    const p = projection(f)
    const beforeAttach = f.delivery.finishChanges.current()
    const detach = f.delivery.attachProjection(p.source)
    expect(f.delivery.finishChanges.current().version).toBeGreaterThan(beforeAttach.version)
    f.delivery.committed(
      { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
      [f.debt],
    )
    const adapter = registryDeliveryAdapter(f.delivery)
    const read = defer<void>()
    const resume = defer<void>()
    const original = adapter.finish
    let calls = 0
    adapter.finish = async (debt) => {
      calls++
      const result = await original(debt)
      if (calls === 1) {
        read.resolve()
        await resume.promise
      }
      return result
    }
    f.delivery.executor.request('chat', () => [])
    await read.promise
    let overtook = false
    const successor = withRegistryProtocolClaim({
      ...f,
      protocol: 'chat',
      work: async () => {
        overtook = true
      },
    })
    if (route === 'projection') p.publish([f.coverage])
    else {
      await f.cursor('005')
      f.delivery.committed(
        { key: f.key, ids: [], writeVersion: f.capability.writeVersion(f.key.groupID) },
        [],
      )
    }
    expect(overtook).toBe(false)
    resume.resolve()
    await successor
    expect(calls).toBe(2)
    expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toEqual({
      kind: 'settled',
      outcome: 'delivered',
    })
    await detach()
  },
)

test('detach revokes authority, joins started work and never retries the peer', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  const gate = defer<void>()
  const entered = defer<void>()
  p.source.committed = vi.fn(async () => {
    entered.resolve()
    await gate.promise
  })
  const detach = f.delivery.attachProjection(p.source)
  const adapter = registryDeliveryAdapter(f.delivery)
  const work = adapter.finish(f.debt)
  await entered.promise
  let detached = false
  const cleanup = detach().then(() => {
    detached = true
  })
  expect(p.source.revoke).toHaveBeenCalledOnce()
  expect(detached).toBe(false)
  gate.resolve()
  await work
  await cleanup
  await detach()
  await adapter.finish(f.debt)
  expect(p.source.committed).toHaveBeenCalledOnce()
  expect(p.source.joinStarted).toHaveBeenCalledOnce()
})

test('legacy and inactive adapter claims serialize on one stable queue', async () => {
  const f = await setup()
  await f.plant([f.record])
  const entered = defer<void>()
  const gate = defer<void>()
  let active = 0
  let maximum = 0
  const work = async () => {
    active++
    maximum = Math.max(maximum, active)
    entered.resolve()
    await gate.promise
    active--
  }
  const first = f.legacy.claim(f.record, work)
  await entered.promise
  const second = registryDeliveryAdapter(f.delivery).claim('chat', work)
  await registryDeliveryAdapter(f.delivery).claim('other', async () => {})
  gate.resolve()
  await Promise.all([first, second])
  expect(maximum).toBe(1)
})

test('replacement refuses healthy, wrong key/context and aborted signal, and lookup never resets failure', async () => {
  const f = await setup()
  await expect(replaceRegistryDeliveryForEntry({ ...f, expected: f.delivery })).rejects.toThrow()
  f.controller.abort(new Error('terminal'))
  const healthy = { ...f.capability, failureSignal: new AbortController().signal }
  expect(registryDeliveryForEntry({ ...f, capability: healthy })).toBe(f.delivery)
  await expect(
    replaceRegistryDeliveryForEntry({
      ...f,
      capability: healthy,
      key: { ...f.key, incarnation: 2 },
      expected: f.delivery,
    }),
  ).rejects.toThrow()
  await expect(
    replaceRegistryDeliveryForEntry({
      ...f,
      capability: healthy,
      context: createAsyncLocalOwnershipContext(),
      expected: f.delivery,
    }),
  ).rejects.toThrow()
  await expect(replaceRegistryDeliveryForEntry({ ...f, expected: f.delivery })).rejects.toThrow()
  expect(f.delivery.owner.isFailed()).toBe(true)
})

test('replacement joins protected claims, coalesces CAS and publishes complete immutable fresh bindings', async () => {
  const f = await setup()
  await f.plant([f.record])
  const otherPending = {
    ...createPendingDrainDouble(),
    list: f.pending.list,
    complete: async () => {},
  }
  bindRegistryOpenedDelivery({ ...f, pending: otherPending })
  const old = createRegistryOpenedBinding(f)
  const entered = defer<void>()
  const gate = defer<void>()
  const claim = old.claim(f.record, async () => {
    entered.resolve()
    await gate.promise
  })
  await entered.promise
  const queuedCallback = vi.fn(async () => {})
  const queued = old.claim(f.record, queuedCallback).catch((e: unknown) => e)
  f.controller.abort(new Error('terminal'))
  const oldRead = vi.spyOn(f.capability, 'read')
  const oldRun = vi.spyOn(f.capability, 'run')
  const signal = new AbortController().signal
  const capability = {
    ...f.capability,
    read: f.fixture.entry().read,
    run: f.fixture.entry().run,
    failureSignal: signal,
  }
  const newRead = vi.spyOn(capability, 'read')
  const newRun = vi.spyOn(capability, 'run')
  let ready = false
  const a = replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery }).then(
    (v) => {
      ready = true
      return v
    },
  )
  const b = replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery })
  await Promise.resolve()
  expect(ready).toBe(false)
  gate.resolve()
  await claim
  const replacement = await a
  expect(await b).toBe(replacement)
  expect(await queued).toBeInstanceOf(DeliveryGenerationRetiredError)
  expect(queuedCallback).not.toHaveBeenCalled()
  expect(oldRead).not.toHaveBeenCalled()
  expect(f.delivery.owner.isFailed()).toBe(true)
  expect(replacement.owner.isFailed()).toBe(false)
  const fresh = openedDeliveryBinding(f.pending)
  const second = openedDeliveryBinding(otherPending)
  expect(() => publishRegistryOpenedBindings({ ...f, expected: f.delivery, replacement })).toThrow(
    'CAS',
  )
  expect(openedDeliveryBinding(f.pending)).toBe(fresh)
  expect(fresh).not.toBe(old)
  expect(fresh?.generation).toBe(replacement.generation)
  expect(second?.generation).toBe(replacement.generation)
  expect(fresh?.failureSignal).toBe(signal)
  expect(fresh?.delivery?.owner).toBe(replacement.owner)
  expect(Object.isFrozen(fresh)).toBe(true)
  expect(Object.isFrozen(fresh?.key)).toBe(true)
  expect(Object.isFrozen(fresh?.delivery)).toBe(true)
  oldRead.mockClear()
  oldRun.mockClear()
  await expect(old.list()).rejects.toBeInstanceOf(DeliveryGenerationRetiredError)
  await expect(old.complete(f.debt.id)).rejects.toBeInstanceOf(DeliveryGenerationRetiredError)
  await expect(old.claim(f.record, queuedCallback)).rejects.toBeInstanceOf(
    DeliveryGenerationRetiredError,
  )
  const source = { prepare: vi.fn(), handoff: vi.fn(), completed: vi.fn(), deliver: vi.fn() }
  expect(() => old.attach(f.context, source)).toThrow(DeliveryGenerationRetiredError)
  await expect(registryDeliveryAdapter(f.delivery).snapshot('chat', [], 0)).rejects.toBeInstanceOf(
    DeliveryGenerationRetiredError,
  )
  await expect(
    handlerCompletionForEntry({ ...f, delivery: f.delivery }).complete([f.debt.id]),
  ).rejects.toBeInstanceOf(DeliveryGenerationRetiredError)
  expect(oldRead).not.toHaveBeenCalled()
  expect(oldRun).not.toHaveBeenCalled()
  expect(queuedCallback).not.toHaveBeenCalled()
  expect(source.prepare).not.toHaveBeenCalled()
  expect(await fresh?.list()).toHaveLength(1)
  const invoke = vi.fn(async () => {})
  await fresh?.claim(f.record, invoke)
  expect(invoke).toHaveBeenCalledOnce()
  const clean = fresh?.attach(f.context, source)
  clean?.()
  await fresh?.complete(f.debt.id)
  expect(newRead).toHaveBeenCalled()
  expect(newRun).toHaveBeenCalled()
  expect(oldRead).not.toHaveBeenCalled()
  expect(oldRun).not.toHaveBeenCalled()
})

test('retired projection callbacks cannot wake a replacement generation', async () => {
  const f = await setup()
  const p = projection(f)
  let late = () => {}
  p.source.subscribeFinishChanges = (fn) => {
    late = fn
    return vi.fn()
  }
  f.delivery.attachProjection(p.source)
  f.controller.abort(new Error('failed'))
  const replacement = await replaceRegistryDeliveryForEntry({
    ...f,
    expected: f.delivery,
    capability: { ...f.capability, failureSignal: new AbortController().signal },
  })
  const revision = replacement.finishChanges.current()
  late()
  expect(replacement.finishChanges.current()).toEqual(revision)
  expect(p.source.revoke).toHaveBeenCalledOnce()
})

test('an inactive executor admits no work and binding factories refuse mixed authority', async () => {
  const f = await setup()
  const read = vi.spyOn(f.capability, 'read')
  f.delivery.executor.request('chat', () => [{ id: 'five', eligible: () => true }])
  await f.delivery.executor.joinOwnership(f.delivery.executor.admitted())
  expect(read).not.toHaveBeenCalled()
  for (const params of [
    { ...f, key: { ...f.key, incarnation: 2 } },
    { ...f, binding: {} },
    { ...f, capability: { ...f.capability } },
  ])
    expect(() => createRegistryOpenedBinding(params)).toThrow('authority mismatch')
})

test('replacement preserves unproven removed-row debt without failure or projection authority', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  f.delivery.activate()
  f.delivery.committed(
    { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
    [f.debt],
  )
  const token = f.delivery.owner.beginFinish(f.debt.id)
  if (!token) throw new Error('Missing attempt')
  const failure = new Error('unfinished')
  f.delivery.owner.finishFailed(token, failure, 100)
  f.controller.abort(new Error('terminal'))
  const capability = { ...f.capability, failureSignal: new AbortController().signal }
  const replacement = await replaceRegistryDeliveryForEntry({
    ...f,
    capability,
    expected: f.delivery,
  })
  expect(replacement.owner.status(f.debt.id)?.lifecycle).toMatchObject({
    kind: 'active',
    phase: 'finishing',
    failure: null,
  })
  expect(replacement.owner.finishDebt(f.debt.id)?.sourceGeneration).toBeNull()
  expect(await registryDeliveryAdapter(replacement).finish(f.debt)).toMatchObject({
    kind: 'deferred',
    after: '001',
    target: '005',
  })
  await expect(
    replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery }),
  ).rejects.toThrow()
})

test('row-removed finishing failure retains the claim until durable finishing recovers without a detached peer retry', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  const failure = new Error('projection failed')
  p.source.committed = vi.fn(async () => {
    throw failure
  })
  const detach = f.delivery.attachProjection(p.source)
  const resume = vi.fn()
  f.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resume()
  })
  f.delivery.committed(
    { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
    [f.debt],
  )
  f.delivery.executor.request('chat', () => [])
  await vi.waitFor(() =>
    expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toMatchObject({
      phase: 'finishing',
      failure: { error: failure },
    }),
  )
  expect(await f.pending.list()).toEqual([])
  expect(resume).not.toHaveBeenCalled()
  let overtook = false
  const successor = withRegistryProtocolClaim({
    ...f,
    protocol: 'chat',
    work: async () => {
      overtook = true
    },
  })
  expect(overtook).toBe(false)
  await detach()
  await successor
  expect(p.source.committed).toHaveBeenCalledOnce()
  expect(resume).toHaveBeenCalledOnce()
})

test('reconstruction truncates at earlier pending members and validates exact done receipts', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  const earlier = { ...f.record, frame: { ...f.record.frame, id: 'earlier', position: '003' } }
  await f.plant([earlier])
  const capture = {
    ...f.coverage,
    prefix: [{ frame: earlier.frame, state: 'pending' as const }, ...f.coverage.prefix],
  }
  expect(
    await reconstructFinishCoverage({ ...f, captures: [capture], current: () => true }),
  ).toMatchObject({ kind: 'deferred', after: '001' })
  const read = f.capability.read
  f.capability.read = (groupID, work) =>
    read(groupID, (reads) =>
      work({
        ...reads,
        appFrameDone: async () => ({ frameID: 'wrong', topicID: 'chat', position: '005' }),
      }),
    )
  expect(
    await reconstructFinishCoverage({
      ...f,
      captures: [{ ...f.coverage, prefix: [{ frame: f.record.frame, state: 'dead' }] }],
      current: () => true,
    }),
  ).toMatchObject({ kind: 'deferred' })
})

test('reconstruction retries a durable version change instead of accepting a stale cursor', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('005')
  const read = f.capability.read
  let changed = false
  f.capability.read = async (groupID, work) => {
    const result = await read(groupID, work)
    if (!changed) {
      changed = true
      await f.cursor('001')
    }
    return result
  }
  expect(
    await reconstructFinishCoverage({ ...f, captures: [], current: () => false }),
  ).toMatchObject({ kind: 'deferred', after: '001' })
})

test('canonical finish debt ends at the completed occurrence instead of a pending successor', async () => {
  const f = await setup()
  const successor = { ...f.record, frame: { ...f.record.frame, id: 'seven', position: '007' } }
  await f.plant([f.record, successor])
  f.delivery.activate()
  const completion = handlerCompletionForEntry(f)
  const coverage = orderedCoverage([f.record, successor])
  bindAppCompletionCoverage(completion, coverage.source)
  await completion.complete([f.debt.id])
  expect(f.delivery.owner.finishDebt(f.debt.id)?.coverage.map((c) => c.through)).toEqual(['005'])
})

test('an exact durable done receipt turns a witnessed pending member into consumable terminal coverage', async () => {
  const f = await setup()
  await f.plant([f.record])
  const drop = { frameID: f.debt.id, topicID: f.debt.topicID, position: f.record.frame.position }
  const id = crypto.randomUUID()
  await f.capability.run(
    { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
    async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
    async (stores) => {
      await stores.incarnation(1).pending.abandon({
        drop,
        notice: {
          id,
          exemption: {
            id,
            key: f.key,
            transition: null,
            cause: 'drop-frame',
            at: 1,
            scope: { kind: 'occurrence', ...drop },
          },
        },
      })
    },
  )
  await f.cursor('001')
  const capture = { ...f.coverage, prefix: [{ frame: f.record.frame, state: 'pending' as const }] }
  const result = await reconstructFinishCoverage({ ...f, captures: [capture], current: () => true })
  expect(result).toMatchObject({ kind: 'ready', coverage: [{ prefix: [{ state: 'completed' }] }] })
  const p = projection(f)
  p.publish([capture])
  const detach = f.delivery.attachProjection(p.source)
  expect(await registryDeliveryAdapter(f.delivery).finish(f.debt)).toEqual({ kind: 'settled' })
  await detach()
})

test('an old detach closure cannot remove a source explicitly reattached to the fresh generation', async () => {
  const f = await setup()
  const old = createRegistryOpenedBinding(f)
  const source = {
    prepare: vi.fn(async () => ({ remaining: 0 })),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {},
  }
  const detach = old.attach(f.context, source)
  f.controller.abort(new Error('terminal'))
  await replaceRegistryDeliveryForEntry({
    ...f,
    expected: f.delivery,
    capability: { ...f.capability, failureSignal: new AbortController().signal },
  })
  const fresh = openedDeliveryBinding(f.pending)
  if (!fresh) throw new Error('Missing fresh binding')
  const clean = fresh.attach(f.context, source)
  detach()
  detach()
  await prepareStoredOpened(f.binding, f.key)
  expect(source.prepare).toHaveBeenCalledOnce()
  clean()
})

test('projection detach latches cleanup before a reentrant revoke callback', async () => {
  const f = await setup()
  const p = projection(f)
  let reentered = false
  let detach: () => Promise<void>
  p.source.revoke = vi.fn(() => {
    if (!reentered) {
      reentered = true
      void detach()
    }
  })
  detach = f.delivery.attachProjection(p.source)
  await detach()
  expect(p.source.revoke).toHaveBeenCalledOnce()
  expect(p.source.joinStarted).toHaveBeenCalledOnce()
})

test('a preconstructed replacement binding cannot start provider work before publication', async () => {
  const f = await setup()
  f.controller.abort(new Error('terminal'))
  const capability = { ...f.capability, failureSignal: new AbortController().signal }
  let attempt: Promise<unknown> | undefined
  registryDeliverySlot(f.binding, f.key).installDispatcher = (delivery, nextCapability) => {
    const candidate = createRegistryOpenedBinding({ ...f, capability: nextCapability, delivery })
    attempt = candidate.list().catch((error: unknown) => error)
  }
  await replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery })
  expect(await attempt).toBeInstanceOf(DeliveryGenerationRetiredError)
})

test('legacy attachment cannot overwrite a context registered by a generation-bound facade', async () => {
  const f = await setup()
  const binding = {}
  const delivery = registryDeliveryForEntry({ ...f, binding })
  const pending = { ...f.pending }
  bindRegistryOpenedDelivery({ ...f, binding, pending })
  const factory = createRegistryOpenedBinding({ ...f, binding, delivery })
  const source = {
    prepare: async () => ({ remaining: 0 }),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {},
  }
  const detach = factory.attach(f.context, source)
  const legacy = openedDeliveryBinding(pending)
  expect(() => legacy?.attach(createAsyncLocalOwnershipContext(), source)).toThrow(
    'shared coordinator context',
  )
  detach()
})

test('commit-then-reject completion retains removed-row debt and never reinvokes the handler', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  const detach = f.delivery.attachProjection(p.source)
  const completion = handlerCompletionForEntry(f)
  const deliver = vi.fn(async () => {
    p.publish([])
    await completion.complete([f.debt.id])
  })
  f.delivery.setDispatcher(deliver)
  f.delivery.owner.register(f.record)
  const run = f.capability.run
  let armed = true
  f.capability.run = async (request, prepare, work, effects) => {
    const result = await run(request, prepare, work, effects)
    if (armed) {
      armed = false
      throw new Error('completion committed then rejected')
    }
    return result
  }
  f.delivery.executor.request('chat', () => [{ id: f.debt.id, eligible: () => true }])
  await vi.waitFor(() =>
    expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      failure: { phase: 'finishing' },
    }),
  )
  expect(await f.pending.list()).toEqual([])
  expect(await f.capability.read(f.key.groupID, (reads) => reads.appCursor(1, 'chat'))).toBe('001')
  let overtook = false
  const successor = withRegistryProtocolClaim({
    ...f,
    protocol: 'chat',
    work: async () => {
      overtook = true
    },
  })
  expect(overtook).toBe(false)
  p.publish([f.coverage])
  await successor
  expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toEqual({
    kind: 'settled',
    outcome: 'delivered',
  })
  expect(deliver).toHaveBeenCalledOnce()
  await detach()
})

test('terminal owner failure closes its generation notifier with the actual failure', async () => {
  const f = await setup()
  const failure = new Error('terminal ownership failure')
  const waited = f.delivery.finishChanges
    .wait(f.delivery.finishChanges.current(), new AbortController().signal)
    .catch((error: unknown) => error)
  f.delivery.owner.fail(failure)
  expect(await waited).toBe(failure)
})

test('replacement refuses a captured signal aborted during hydration even if the capability signal is restored', async () => {
  const f = await setup()
  f.controller.abort(new Error('old terminal'))
  const stop = new AbortController()
  const capability = { ...f.capability, failureSignal: stop.signal }
  const read = capability.read
  let first = true
  capability.read = async (groupID, work) => {
    const result = await read(groupID, work)
    if (first) {
      first = false
      stop.abort(new Error('replacement terminal'))
      capability.failureSignal = new AbortController().signal
    }
    return result
  }
  await expect(
    replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery }),
  ).rejects.toThrow('aborted')
  expect(registryDeliveryForEntry({ ...f, capability })).toBe(f.delivery)
})
