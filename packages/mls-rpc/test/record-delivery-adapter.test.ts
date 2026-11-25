import {
  APP_TOPIC_LABEL,
  type AppCompletionCoverage,
  bindAppCompletionCoverage,
  compareLogPositions,
  type FinishDebt,
  type GroupCrypto,
  normaliseOpenedAppHandler,
  type OpenedDeliveryBinding,
  openedDeliveryBinding,
  type PendingAppFrame,
} from '@kumiai/rpc'
import { createPendingDrainDouble } from '@kumiai/rpc-conformance'
import { defer } from '@sozai/async'
import { expect, test, vi } from 'vitest'

import { entryClockOwner } from '../src/entry-capability.js'
import { bindGroupBatchOptions, groupBatchFor } from '../src/group-batch-binding.js'
import {
  handlerCompletionForEntry,
  handlerCompletionForGeneration,
} from '../src/handler-completion.js'
import { bindRegistryOpenedDelivery, prepareStoredOpened } from '../src/opened-delivery.js'
import {
  createRegistryOpenedBinding,
  DeliveryGenerationRetiredError,
  type DeliveryProjection,
  joinRegistryStoredDelivery,
  liveRegistryOpenedFacades,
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

async function setup(cap?: number) {
  const f = await completionFixture('double', true)
  const binding = {}
  if (cap !== undefined)
    bindGroupBatchOptions(binding, { maxBatchFrames: cap, maxBatchWorkMs: 1000 })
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
      current: (coverage) =>
        current &&
        captures.some(
          (published) =>
            published.generation === coverage.generation &&
            published.topicID === coverage.topicID &&
            published.key.groupID === coverage.key.groupID &&
            published.key.incarnation === coverage.key.incarnation &&
            published.previous === coverage.previous,
        ),
      committed: vi.fn((_ids: Array<string>, consumed: Array<AppCompletionCoverage>) => {
        for (const item of consumed) {
          if (item.through === null) continue
          captures = captures.map((live) =>
            live.topicID !== item.topicID || live.generation !== item.generation
              ? live
              : {
                  ...live,
                  previous: item.through,
                  prefix: live.prefix.filter(
                    (member) =>
                      compareLogPositions(member.frame.position, item.through as string) > 0,
                  ),
                },
          )
        }
      }),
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
      const witness = orderedCoverage([f.record], ['completed'])
      // The canonical root, rather than a manual proof hook, publishes the cursor revision.
      const captured = witness.source.capture([]).map((c) => ({ ...c, previous: '001' }))
      let available = true
      const registration = bindAppCompletionCoverage(handlerCompletionForEntry(f), {
        capture: () => (available ? captured : []),
        current: () => true,
        committed: () => {
          available = false
        },
      })
      if (!registration) throw new Error('Missing canonical registration')
      try {
        await registration.advance()
      } finally {
        registration.unbind()
      }
    }
    expect(overtook).toBe(false)
    resume.resolve()
    await vi.waitFor(
      () => expect(calls, 'canonical revision must wake a second finishing turn').toBe(2),
      {
        timeout: 1500,
      },
    )
    await successor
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
  await expect(replaceRegistryDeliveryForEntry({ ...f, expected: f.delivery })).rejects.toThrow(
    new TypeError('Delivery replacement refused'),
  )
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
  ).rejects.toThrow(new TypeError('Delivery replacement refused'))
  await expect(
    replaceRegistryDeliveryForEntry({
      ...f,
      capability: healthy,
      context: createAsyncLocalOwnershipContext(),
      expected: f.delivery,
    }),
  ).rejects.toThrow(new TypeError('Delivery replacement refused'))
  await expect(replaceRegistryDeliveryForEntry({ ...f, expected: f.delivery })).rejects.toThrow(
    new TypeError('Delivery replacement refused'),
  )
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
    handlerCompletionForGeneration({ ...f, delivery: f.delivery }).complete([f.debt.id]),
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

test('a revoked capture cannot borrow currentness from another projection on the same topic', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  const a = projection(f)
  const b = projection(f)
  a.publish([f.coverage])
  b.publish([{ ...f.coverage, through: null, prefix: [] }])
  const detachA = f.delivery.attachProjection(a.source)
  const detachB = f.delivery.attachProjection(b.source)
  const read = f.capability.read
  let revoke = true
  f.capability.read = (groupID, work) =>
    read(groupID, async (reads) => {
      if (revoke) {
        revoke = false
        a.source.revoke()
      }
      return await work(reads)
    })
  expect(await registryDeliveryAdapter(f.delivery).finish(f.debt)).toMatchObject({
    kind: 'deferred',
    after: '001',
    target: '005',
  })
  expect(await f.capability.read(f.key.groupID, (r) => r.appCursor(1, 'chat'))).toBe('001')
  expect(a.source.coverage.committed).not.toHaveBeenCalled()
  await detachA()
  await detachB()
})

test('finishing commits each projection once with only that projection’s consumed occurrences', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  const a = projection(f)
  const b = projection(f)
  const six = { ...f.record, frame: { ...f.record.frame, id: 'six', position: '006' } }
  const next = {
    ...f.coverage,
    previous: '005',
    through: '006',
    prefix: [{ frame: six.frame, state: 'completed' as const }],
  }
  a.publish([f.coverage, f.coverage])
  b.publish([next])
  a.source.coverage.committed = vi.fn(
    (ids: Array<string>, coverage: Array<AppCompletionCoverage>) => {
      expect(ids).toEqual(['five'])
      expect(coverage.map((c) => c.through)).toEqual(['005'])
      a.publish([])
    },
  )
  b.source.coverage.committed = vi.fn(
    (ids: Array<string>, coverage: Array<AppCompletionCoverage>) => {
      expect(ids).toEqual(['six'])
      expect(coverage.map((c) => c.through)).toEqual(['006'])
      b.publish([])
    },
  )
  const detachA = f.delivery.attachProjection(a.source)
  const detachB = f.delivery.attachProjection(b.source)
  expect(
    await registryDeliveryAdapter(f.delivery).finish({ ...f.debt, coverage: [f.coverage, next] }),
  ).toEqual({ kind: 'settled' })
  expect(a.source.coverage.committed).toHaveBeenCalledOnce()
  expect(b.source.coverage.committed).toHaveBeenCalledOnce()
  expect(a.source.committed).toHaveBeenCalledExactlyOnceWith(['five'])
  expect(b.source.committed, 'five must not acknowledge another debt').not.toHaveBeenCalled()
  expect(
    await registryDeliveryAdapter(f.delivery).finish({
      ...f.debt,
      id: 'six',
      record: six,
      topicID: six.frame.topicID,
      coverage: [next],
    }),
  ).toEqual({ kind: 'settled' })
  expect(b.source.committed).toHaveBeenCalledExactlyOnceWith(['six'])
  await detachA()
  await detachB()
})

async function assertReplacementHeld(read: ReturnType<typeof vi.fn>, ready: () => boolean) {
  let observations = 0
  await vi.waitFor(() => {
    expect(
      read,
      'hydration must not run before protected ownership releases',
    ).not.toHaveBeenCalled()
    expect(ready(), 'replacement must remain pending behind the held root').toBe(false)
    observations++
    expect(observations).toBeGreaterThanOrEqual(3)
  })
}

test.each(['executor', 'started', 'lane'] as const)(
  'replacement waits for a hung %s ownership root',
  async (kind) => {
    const f = await setup()
    const entered = defer<void>()
    const gate = defer<void>()
    let held: Promise<unknown>
    if (kind === 'executor') {
      const adapter = registryDeliveryAdapter(f.delivery)
      const claim = adapter.claim
      adapter.claim = async (protocol, work) => {
        const value = await claim(protocol, work)
        entered.resolve()
        await gate.promise
        return value
      }
      f.delivery.activate()
      f.delivery.executor.request('chat', () => [])
      held = entered.promise
    } else if (kind === 'started') {
      await f.plant([f.record])
      held = handlerCompletionForEntry(f).transact([f.debt.id], async () => {
        entered.resolve()
        await gate.promise
      })
    } else
      held = withRegistryProtocolClaim({
        ...f,
        protocol: 'chat',
        work: async () => {
          entered.resolve()
          await gate.promise
        },
      })
    await entered.promise
    f.controller.abort(new Error('terminal'))
    const newRead = vi.fn()
    const capability = {
      ...f.capability,
      failureSignal: new AbortController().signal,
      read: f.fixture.entry().read,
    }
    const read = capability.read
    capability.read = (groupID, work) => {
      newRead()
      return read(groupID, work)
    }
    let ready = false
    const replacement = replaceRegistryDeliveryForEntry({
      ...f,
      capability,
      expected: f.delivery,
    }).then((value) => {
      ready = true
      return value
    })
    try {
      await assertReplacementHeld(newRead, () => ready)
    } finally {
      gate.resolve()
    }
    await held.catch(() => {})
    await replacement
    expect(newRead).toHaveBeenCalled()
    expect(ready).toBe(true)
  },
)

test('failed projection attachment unsubscribes and revokes before returning the error', async () => {
  const f = await setup()
  const p = projection(f)
  const unsubscribe = vi.fn()
  p.source.subscribeFinishChanges = () => unsubscribe
  p.source.coverage.capture = () => {
    throw new Error('capture failed')
  }
  expect(() => f.delivery.attachProjection(p.source)).toThrow('capture failed')
  expect(unsubscribe).toHaveBeenCalledOnce()
  expect(p.source.revoke).toHaveBeenCalledOnce()
  p.source.coverage.capture = vi.fn(() => [])
  await f.done()
  await f.cursor('005')
  await registryDeliveryAdapter(f.delivery).finish(f.debt)
  expect(p.source.coverage.capture).not.toHaveBeenCalled()
})

test('legacy detach cannot remove the same source reattached after replacement', async () => {
  const f = await setup()
  const source = {
    prepare: vi.fn(async () => ({ remaining: 0 })),
    handoff: async () => {},
    completed: async () => {},
    deliver: async () => {},
  }
  const detach = f.legacy.attach(f.context, source)
  f.controller.abort(new Error('terminal'))
  await replaceRegistryDeliveryForEntry({
    ...f,
    expected: f.delivery,
    capability: { ...f.capability, failureSignal: new AbortController().signal },
  })
  const fresh = openedDeliveryBinding(f.pending)
  if (!fresh) throw new Error('Missing binding')
  const clean = fresh.attach(f.context, source)
  detach()
  detach()
  await prepareStoredOpened(f.binding, f.key)
  expect(source.prepare).toHaveBeenCalledOnce()
  clean()
})

test('a resolved missing-row completion does not itself publish a delivery proof', async () => {
  const f = await setup()
  f.delivery.activate()
  f.delivery.owner.register(f.record)
  f.delivery.setDispatcher(async () => {})
  const proof = vi.spyOn(f.delivery.owner, 'completionCommitted')
  await registryDeliveryAdapter(f.delivery).deliver(f.record)
  expect(proof).not.toHaveBeenCalled()
})

test.each([false, true])(
  'a proven legacy completion survives service failure and reports only when active %s',
  async (active) => {
    const f = await setup()
    if (active) f.delivery.activate()
    const report = vi.spyOn(console, 'error').mockImplementation(() => {})
    await f.plant([f.record])
    const source = orderedCoverage([f.record])
    const committed = vi.spyOn(source.source, 'committed')
    bindAppCompletionCoverage(handlerCompletionForEntry(f), source.source)
    const run = f.capability.run
    f.capability.run = async (request, prepare, work, effects) => {
      const result = await run(request, prepare, work, effects)
      f.controller.abort(new Error('late terminal'))
      return result
    }
    await expect(handlerCompletionForEntry(f).complete([f.debt.id])).resolves.toBeUndefined()
    expect(committed).toHaveBeenCalledOnce()
    expect(f.delivery.owner.isFailed()).toBe(true)
    if (active)
      expect(report).toHaveBeenCalledWith(
        '[@kumiai/mls-rpc] Completion committed after delivery retirement',
        expect.any(DeliveryGenerationRetiredError),
      )
    else expect(report).not.toHaveBeenCalled()
    report.mockRestore()
  },
)

test('replacement retains dispatch obligations after a proven removal races service failure', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  f.delivery.attachProjection(p.source)
  f.delivery.owner.register(f.record)
  f.delivery.setDispatcher(async () => {
    p.publish([])
    await handlerCompletionForEntry(f).complete([f.debt.id])
  })
  const run = f.capability.run
  f.capability.run = async (request, prepare, work, effects) => {
    const value = await run(request, prepare, work, effects)
    f.controller.abort(new Error('failed after commit'))
    return value
  }
  await registryDeliveryAdapter(f.delivery)
    .deliver(f.record)
    .catch(() => {})
  expect(await f.pending.list()).toEqual([])
  const replacement = await replaceRegistryDeliveryForEntry({
    ...f,
    expected: f.delivery,
    capability: { ...f.fixture.entry(), failureSignal: new AbortController().signal },
  })
  expect(
    replacement.owner.snapshot().records.find((record) => record.id === f.debt.id)?.lifecycle,
  ).toMatchObject({
    kind: 'active',
    phase: 'finishing',
    finishDebt: { id: 'five', coverage: [expect.objectContaining({ through: '005' })] },
  })
  expect(replacement.owner.status(f.debt.id)?.lifecycle).toMatchObject({
    kind: 'active',
    phase: 'finishing',
  })
})

test('reconstruction bounds prefix work and version retries under the batch budget', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  bindGroupBatchOptions(entryClockOwner(f.capability), {
    maxBatchFrames: 3,
    maxBatchWorkMs: 60_000,
  })
  let turns = 0
  let reads = 0
  const read = f.capability.read
  f.capability.read = async (groupID, work) => {
    turns++
    const value = await read(groupID, (r) =>
      work({
        ...r,
        appFrame: async (...args) => {
          reads++
          if (reads > 9) throw new Error('unbounded reconstruction reads')
          return r.appFrame(...args)
        },
      }),
    )
    await f.cursor('001')
    return value
  }
  const result = await reconstructFinishCoverage({
    ...f,
    captures: Array.from({ length: 100 }, () => f.coverage),
    current: () => true,
  })
  expect(result).toMatchObject({ kind: 'deferred' })
  expect(reads).toBeLessThanOrEqual(9)
  expect(turns).toBe(3)
})

test('closed facade graphs are collectible and the weak slot prunes to its live facade count', async () => {
  const collect = global.gc
  expect(collect).toBeTypeOf('function')
  if (!collect) throw new Error('Facade ownership test requires --expose-gc')
  const f = await setup()
  function closedFacade() {
    const pending = {
      ...createPendingDrainDouble(),
      list: async () => [],
      complete: async () => {},
    }
    bindRegistryOpenedDelivery({ ...f, pending })
    return new WeakRef(pending)
  }
  const references = Array.from({ length: 20 }, closedFacade)
  for (let attempt = 0; attempt < 100; attempt++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
    collect()
    if (references.every((reference) => reference.deref() === undefined)) break
  }
  expect(references.every((reference) => reference.deref() === undefined)).toBe(true)
  expect(liveRegistryOpenedFacades(f.binding, f.key)).toEqual([f.pending])
  expect(registryDeliverySlot(f.binding, f.key).facades.size).toBe(1)
})

test('reconstruction fences start at provider read admission, after queued writes', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('005')
  const read = f.capability.read
  const reads = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    await f.cursor('005')
    return read(groupID, work)
  })
  try {
    const result = await reconstructFinishCoverage({
      capability: f.capability,
      debt: f.debt,
      captures: [],
      current: () => false,
    })
    expect(result, 'queued writes must not turn a satisfied finishing proof into a wait').toEqual({
      kind: 'satisfied',
      writeVersion: f.capability.writeVersion(f.key.groupID),
    })
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    reads.mockRestore()
    f.detach()
  }
})

test('snapshot fences start at provider read admission, after queued writes', async () => {
  const f = await setup()
  await f.plant([f.record])
  const read = f.capability.read
  const reads = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    await f.cursor('001')
    return read(groupID, work)
  })
  try {
    await expect(
      registryDeliveryAdapter(f.delivery).snapshot('chat', [], 0),
      'writes queued before read admission cannot invalidate the snapshot',
    ).resolves.toMatchObject({ pending: [f.record] })
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    reads.mockRestore()
    f.detach()
  }
})

test.each(['present', 'finishing'] as const)(
  'snapshot does not rediscover an already %s record through another provider root',
  async (state) => {
    const f = await setup()
    await f.plant([f.record])
    f.delivery.owner.register(f.record)
    if (state === 'finishing') {
      await handlerCompletionForGeneration({ ...f, delivery: f.delivery }).complete([
        f.record.frame.id,
      ])
      f.delivery.owner.completionCommitted(
        {
          key: f.key,
          ids: [f.record.frame.id],
          writeVersion: f.capability.writeVersion(f.key.groupID),
        },
        [f.debt],
      )
    }
    const read = f.capability.read
    const reads = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
      const result = await read(groupID, work)
      if (reads.mock.calls.length > 1) await f.cursor('001')
      return result
    })
    try {
      await expect(
        registryDeliveryAdapter(f.delivery).snapshot('chat', [f.record.frame.id], 0),
        'one authoritative pending snapshot needs no redundant receipt root',
      ).resolves.toMatchObject({ pending: state === 'present' ? [f.record] : [], absent: [] })
      expect(reads).toHaveBeenCalledTimes(1)
      if (state === 'finishing')
        expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle).toMatchObject({
          kind: 'active',
          phase: 'finishing',
        })
    } finally {
      reads.mockRestore()
      f.detach()
    }
  },
)

test('snapshot retries are capped when durable versions keep moving', async () => {
  const f = await setup()
  const read = f.capability.read
  let calls = 0
  f.capability.read = async (groupID, work) => {
    if (++calls > 3) throw new Error('unbounded snapshot reads')
    const result = await read(groupID, work)
    await f.cursor('001')
    return result
  }
  await expect(registryDeliveryAdapter(f.delivery).snapshot('chat', [], 0)).rejects.toThrow(
    'snapshot moved repeatedly',
  )
  expect(calls).toBe(3)
})

test('a reconstruction turn yields only a budgeted terminal prefix', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  bindGroupBatchOptions(entryClockOwner(f.capability), {
    maxBatchFrames: 3,
    maxBatchWorkMs: 60_000,
  })
  const prefix = Array.from({ length: 100 }, (_, index) => ({
    state: 'completed' as const,
    frame: {
      ...f.record.frame,
      id: `record-${index}`,
      position: String(index + 2).padStart(3, '0'),
    },
  }))
  const coverage = { ...f.coverage, through: '101', prefix }
  const result = await reconstructFinishCoverage({
    ...f,
    debt: { ...f.debt, coverage: [coverage] },
    captures: [coverage],
    current: () => true,
  })
  expect(result).toMatchObject({ kind: 'ready', coverage: [{ through: '003' }] })
  if (result.kind !== 'ready') throw new Error('Missing bounded prefix')
  expect(result.coverage[0]?.prefix).toHaveLength(2)
})

test.each([false, true])(
  'replacement discharges satisfied debt with delivered receipt %s',
  async (receipt) => {
    const f = await setup()
    await f.done()
    await f.cursor('005')
    f.delivery.activate()
    f.delivery.committed(
      { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
      [f.debt],
    )
    expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
    })
    f.controller.abort(new Error('terminal'))
    const capability = { ...f.fixture.entry(), failureSignal: new AbortController().signal }
    if (receipt) {
      const read = capability.read
      capability.read = (groupID, work) =>
        read(groupID, (reads) =>
          work({
            ...reads,
            appFrameDone: async () => ({
              frameID: f.record.frame.id,
              topicID: f.record.frame.topicID,
              position: f.record.frame.position,
            }),
          }),
        )
    }
    const replacement = await replaceRegistryDeliveryForEntry({
      ...f,
      expected: f.delivery,
      capability,
    })
    expect(replacement.owner.finishDebt(f.debt.id)).toBeNull()
    expect(replacement.owner.activeIDs('chat')).toEqual([])
    expect(replacement.owner.status(f.debt.id)?.lifecycle).toEqual({
      kind: 'settled',
      outcome: receipt ? 'delivered' : 'removed',
    })
  },
)

test('projection doubles refuse foreign generations, cursors and keys and stay revoked', async () => {
  const f = await setup()
  const p = projection(f)
  p.publish([f.coverage])
  expect(p.source.coverage.current(f.coverage)).toBe(true)
  expect(p.source.coverage.current({ ...f.coverage, generation: 44 })).toBe(false)
  expect(p.source.coverage.current({ ...f.coverage, previous: '002' })).toBe(false)
  expect(p.source.coverage.current({ ...f.coverage, key: { ...f.key, incarnation: 2 } })).toBe(
    false,
  )
  p.source.revoke()
  p.publish([f.coverage])
  expect(p.source.coverage.current(f.coverage)).toBe(false)
})

test('replacement keeps an uncompleted durable row pending for a fresh dispatch', async () => {
  const f = await setup()
  await f.plant([f.record])
  f.delivery.activate()
  f.delivery.owner.register(f.record)
  f.controller.abort(new Error('terminal'))
  const replacement = await replaceRegistryDeliveryForEntry({
    ...f,
    expected: f.delivery,
    capability: { ...f.fixture.entry(), failureSignal: new AbortController().signal },
  })
  expect(replacement.owner.status(f.debt.id)?.lifecycle).toMatchObject({
    kind: 'active',
    phase: 'pending',
  })
  expect(replacement.owner.finishDebt(f.debt.id)).toBeNull()
})

test('replacement refuses an absent record whose durable done receipt names another occurrence', async () => {
  const f = await setup()
  f.delivery.owner.register(f.record)
  f.controller.abort(new Error('terminal'))
  const capability = { ...f.fixture.entry(), failureSignal: new AbortController().signal }
  const read = capability.read
  capability.read = (groupID, work) =>
    read(groupID, (reads) =>
      work({
        ...reads,
        appFrameDone: async () => ({ frameID: 'foreign', topicID: 'chat', position: '005' }),
      }),
    )
  await expect(
    replaceRegistryDeliveryForEntry({ ...f, expected: f.delivery, capability }),
  ).rejects.toThrow('receipt identity mismatch')
  expect(registryDeliveryForEntry({ ...f, capability })).toBe(f.delivery)
})

test.each(['finish', 'snapshot'] as const)(
  'queued %s reads cancel before provider admission when the captured signal aborts',
  async (kind) => {
    const f = await setup()
    await f.done()
    await f.cursor('001')
    const scheduler = groupBatchFor(f.binding, f.key.groupID)
    const entered = defer<void>()
    const gate = defer<void>()
    const control = scheduler.schedule({
      source: 'held-control-root',
      kind: 'control',
      run: async () => {
        entered.resolve()
        await gate.promise
      },
    })
    await entered.promise
    const read = vi.spyOn(f.capability, 'read')
    const scheduled = vi.spyOn(scheduler, 'schedule')
    const adapter = registryDeliveryAdapter(f.delivery)
    let settled = false
    let outcome: unknown
    const work = (
      kind === 'finish' ? adapter.finish(f.debt) : adapter.snapshot('chat', [], 0)
    ).then(
      (value) => {
        settled = true
        outcome = value
      },
      (error: unknown) => {
        settled = true
        outcome = error
      },
    )
    expect(scheduled).toHaveBeenCalledOnce()
    const failure = new Error('captured generation cancelled')
    f.controller.abort(failure)
    try {
      await vi.waitFor(() =>
        expect(settled, 'queued reads must withdraw while the control root remains held').toBe(
          true,
        ),
      )
    } finally {
      gate.resolve()
    }
    await control
    await work
    expect(outcome).toBe(failure)
    expect(read).not.toHaveBeenCalled()
  },
)

test.each(['finish', 'snapshot'] as const)(
  'queued %s reads recheck terminal generation health before calling the provider',
  async (kind) => {
    const f = await setup()
    await f.done()
    await f.cursor('001')
    const scheduler = groupBatchFor(f.binding, f.key.groupID)
    const entered = defer<void>()
    const gate = defer<void>()
    const control = scheduler.schedule({
      source: 'held-control-root',
      kind: 'control',
      run: async () => {
        entered.resolve()
        await gate.promise
      },
    })
    await entered.promise
    const read = vi.spyOn(f.capability, 'read')
    const scheduled = vi.spyOn(scheduler, 'schedule')
    const adapter = registryDeliveryAdapter(f.delivery)
    const work = (
      kind === 'finish' ? adapter.finish(f.debt) : adapter.snapshot('chat', [], 0)
    ).catch((error: unknown) => error)
    expect(scheduled).toHaveBeenCalledOnce()
    f.delivery.owner.fail(new Error('terminal generation'))
    expect(f.controller.signal.aborted).toBe(false)
    gate.resolve()
    await control
    expect(await work).toBeInstanceOf(DeliveryGenerationRetiredError)
    expect(read).not.toHaveBeenCalled()
  },
)

test.each(['satisfied', 'ready'] as const)(
  'a one-frame reconstruction budget can establish %s for its own occurrence',
  async (kind) => {
    const f = await setup()
    await f.done()
    await f.cursor(kind === 'satisfied' ? '005' : '001')
    bindGroupBatchOptions(entryClockOwner(f.capability), {
      maxBatchFrames: 1,
      maxBatchWorkMs: 60_000,
    })
    expect(
      await reconstructFinishCoverage({ ...f, captures: [f.coverage], current: () => true }),
    ).toMatchObject({ kind })
  },
)

test('finishing acknowledges its completed record without acknowledging a captured pending successor', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('005')
  const successor = { ...f.record, frame: { ...f.record.frame, id: 'seven', position: '007' } }
  await f.plant([successor])
  const p = projection(f)
  p.publish([
    {
      ...f.coverage,
      through: '007',
      prefix: [...f.coverage.prefix, { frame: successor.frame, state: 'pending' }],
    },
  ])
  const detach = f.delivery.attachProjection(p.source)
  expect(await registryDeliveryAdapter(f.delivery).finish(f.debt)).toEqual({ kind: 'settled' })
  expect(p.source.committed).toHaveBeenCalledExactlyOnceWith(['five'])
  expect((await f.pending.list()).map((record) => record.frame.id)).toEqual(['seven'])
  await detach()
})

test('canonical consumed coverage still owes its own peer acknowledgement', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  const detach = f.delivery.attachProjection(p.source)
  await handlerCompletionForEntry(f).complete(['five'])
  expect(p.source.coverage.capture([])[0]?.prefix).toEqual([])
  const debt = f.delivery.owner.finishDebt('five')
  expect(debt).not.toBeNull()
  const adapter = registryDeliveryAdapter(f.delivery)
  expect(await adapter.finish(debt ?? f.debt)).toEqual({ kind: 'settled' })
  expect(
    p.source.committed,
    'canonical coverage must retain its acknowledgement',
  ).toHaveBeenCalledExactlyOnceWith(['five'])
  await adapter.finish(debt ?? f.debt)
  expect(p.source.committed).toHaveBeenCalledOnce()
  await detach()
})

test.each(['deferred', 'rejected'] as const)(
  'owed acknowledgement survives a %s finish call',
  async (route) => {
    const f = await setup()
    await f.done()
    await f.cursor('001')
    const p = projection(f)
    p.publish([f.coverage])
    const detach = f.delivery.attachProjection(p.source)
    const adapter = registryDeliveryAdapter(f.delivery)
    const debt =
      route === 'deferred'
        ? {
            ...f.debt,
            coverage: [...f.debt.coverage, { ...f.coverage, topicID: 'other', prefix: [] }],
          }
        : f.debt
    if (route === 'rejected') {
      const consumed = p.source.coverage.committed
      p.source.coverage.committed = vi.fn((ids, coverage) => {
        consumed(ids, coverage)
        throw new Error('projection notification failed after consumption')
      })
      await expect(adapter.finish(debt)).rejects.toThrow(
        'projection notification failed after consumption',
      )
    } else {
      expect(await adapter.finish(debt)).toMatchObject({ kind: 'deferred', topicID: 'other' })
      await f.capability.run(
        { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
        async (stores) => stores.incarnation(1).cursor.save('other', '005'),
      )
    }
    expect(p.source.coverage.capture([])[0]?.prefix).toEqual([])
    expect(p.source.committed).not.toHaveBeenCalled()
    expect(await adapter.finish(debt)).toEqual({ kind: 'settled' })
    expect(
      p.source.committed,
      'proven consumption must survive another finish call',
    ).toHaveBeenCalledExactlyOnceWith(['five'])
    await detach()
  },
)

test('replacement refuses a capability registered to another coordinator', async () => {
  const f = await setup()
  f.controller.abort(new Error('terminal'))
  const capability = f.fixture.entry()
  expect(entryClockOwner(capability)).not.toBe(f.binding)
  expect(entryClockOwner(capability)).not.toBe(capability)
  await expect(
    replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery }),
  ).rejects.toThrow('Delivery replacement refused')
})

test('replacement waits for a legacy claim admitted during hydration', async () => {
  const f = await setup()
  f.controller.abort(new Error('terminal'))
  const entered = defer<void>()
  const release = defer<void>()
  const claimEntered = defer<void>()
  const claimRelease = defer<void>()
  const raw = f.fixture.entry()
  let first = true
  const capability = {
    ...raw,
    failureSignal: new AbortController().signal,
    read: (async (groupID, work) => {
      if (first) {
        first = false
        entered.resolve()
        await release.promise
      }
      return raw.read(groupID, work)
    }) as typeof raw.read,
  }
  let ready = false
  const replacement = replaceRegistryDeliveryForEntry({
    ...f,
    capability,
    expected: f.delivery,
  }).then((value) => {
    ready = true
    return value
  })
  await entered.promise
  const claim = withRegistryProtocolClaim({
    ...f,
    protocol: 'chat',
    work: async () => {
      claimEntered.resolve()
      await claimRelease.promise
    },
  })
  await claimEntered.promise
  release.resolve()
  try {
    let observations = 0
    await vi.waitFor(() => {
      expect(ready, 'late legacy claim must block publication').toBe(false)
      expect(++observations).toBeGreaterThanOrEqual(3)
    })
  } finally {
    claimRelease.resolve()
    await claim
    await replacement
  }
})

test('a detached finishing projection cannot start a provider root after its join', async () => {
  const f = await setup()
  await f.done()
  await f.cursor('001')
  const a = projection(f)
  const b = projection(f)
  const six = {
    ...f.record,
    frame: { ...f.record.frame, id: 'six', topicID: 'other', position: '006' },
  }
  const next = {
    ...f.coverage,
    topicID: 'other',
    previous: null,
    through: '006',
    prefix: [{ frame: six.frame, state: 'completed' as const }],
  }
  a.publish([f.coverage])
  b.publish([next])
  const detachA = f.delivery.attachProjection(a.source)
  const detachB = f.delivery.attachProjection(b.source)
  const entered = defer<void>()
  const release = defer<void>()
  const run = f.capability.run
  let rootsStarted = 0
  const roots = vi
    .spyOn(f.capability, 'run')
    .mockImplementation(async (request, prepare, work, effects) => {
      if (++rootsStarted > 1) throw new Error('Detached provider root attempted')
      entered.resolve()
      await release.promise
      return run(request, prepare, work, effects)
    })
  const finishing = registryDeliveryAdapter(f.delivery).finish({
    ...f.debt,
    coverage: [f.coverage, next],
  })
  await entered.promise
  await detachB()
  release.resolve()
  const result = await finishing.catch((error: unknown) => error)
  expect(
    roots,
    'detached projection must start no provider root after its joined disposal',
  ).toHaveBeenCalledOnce()
  expect(result).toMatchObject({ kind: 'deferred', target: '006' })
  await detachA()
})

test.each(['remove', 'reconcile', 'completion', 'proof-only', 'replacement'] as const)(
  'carry M1 acknowledgement entries drain after repeated %s settlements',
  async (route) => {
    const f = await setup()
    const p = projection(f)
    const detach = f.delivery.attachProjection(p.source)
    let owed: Map<unknown, unknown> | undefined
    const set = Map.prototype.set
    const writes = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
      this: Map<unknown, unknown>,
      key: unknown,
      value: unknown,
    ) {
      if (value instanceof Map || value instanceof Set) {
        const members = [...value.keys()]
        if (
          members.some(
            (a) =>
              typeof a === 'object' && a !== null && 'projection' in a && a.projection === p.source,
          )
        )
          owed = this
      }
      return set.call(this, key, value)
    })
    try {
      for (let index = 0; index < (route === 'replacement' ? 1 : 20); index++) {
        const record = {
          ...f.record,
          frame: {
            ...f.record.frame,
            id: `settled-${index}`,
            position: `${index + 10}`.padStart(3, '0'),
          },
        }
        await f.plant([record])
        if (route !== 'proof-only') f.delivery.owner.register(record)
        p.publish([
          {
            ...f.coverage,
            previous: await f.capability.read(f.key.groupID, (r) => r.appCursor(1, 'chat')),
            through: record.frame.position,
            prefix: [{ frame: record.frame, state: 'pending' }],
          },
        ])
        await handlerCompletionForEntry(f).complete([record.frame.id])
        expect(owed).toBeDefined()
        const proof = {
          key: f.key,
          ids: [record.frame.id],
          writeVersion: f.capability.writeVersion(f.key.groupID),
        }
        if (route === 'replacement') {
          f.controller.abort(new Error('replace acknowledgement owner'))
          await replaceRegistryDeliveryForEntry({
            ...f,
            expected: f.delivery,
            capability: { ...f.fixture.entry(), failureSignal: new AbortController().signal },
          })
        } else if (route === 'remove' || route === 'proof-only')
          f.delivery.owner.removeCommitted({ ...proof, reason: 'removed' })
        else if (route === 'completion') f.delivery.owner.completionCommitted(proof, [])
        else
          f.delivery.owner.reconcile({
            protocol: 'chat',
            read: f.delivery.owner.version(),
            writeVersion: proof.writeVersion,
            pending: [],
            absent: [{ id: record.frame.id, outcome: 'removed' }],
          })
        expect(
          owed?.size,
          'settlement must drain acknowledgement ownership instead of growing it',
        ).toBe(0)
      }
    } finally {
      writes.mockRestore()
      await detach()
    }
  },
)

test('dead-only cursor turns do not accumulate peer acknowledgement entries', async () => {
  const f = await setup()
  const p = projection(f)
  const detach = f.delivery.attachProjection(p.source)
  const retained = new Set<Map<unknown, unknown>>()
  const set = Map.prototype.set
  const writes = vi.spyOn(Map.prototype, 'set').mockImplementation(function (
    this: Map<unknown, unknown>,
    key: unknown,
    value: unknown,
  ) {
    if (
      value instanceof Set &&
      [...value].some(
        (a) =>
          typeof a === 'object' && a !== null && 'projection' in a && a.projection === p.source,
      )
    )
      retained.add(this)
    return set.call(this, key, value)
  })
  try {
    f.delivery.activate()
    for (let index = 0; index < 20; index++) {
      const record = {
        ...f.record,
        frame: {
          ...f.record.frame,
          id: `dead-only-${index}`,
          position: `${index + 10}`.padStart(3, '0'),
        },
      }
      await f.plant([record], true)
      p.publish([
        {
          ...f.coverage,
          previous: await f.capability.read(f.key.groupID, (reads) => reads.appCursor(1, 'chat')),
          through: record.frame.position,
          prefix: [{ frame: record.frame, state: 'dead' }],
        },
      ])
      await vi.waitFor(async () =>
        expect(await f.capability.read(f.key.groupID, (reads) => reads.appCursor(1, 'chat'))).toBe(
          record.frame.position,
        ),
      )
      expect(
        [...retained].reduce((size, map) => size + map.size, 0),
        'dead occurrences have no peer record acknowledgement debt',
      ).toBe(0)
    }
    expect(p.source.committed).not.toHaveBeenCalled()
  } finally {
    writes.mockRestore()
    await detach()
    await f.fixture.close()
  }
})

test('completed captures wait for record finishing instead of starting dead-prefix discovery', async () => {
  const f = await setup()
  await f.done()
  f.delivery.activate()
  const p = projection(f)
  p.publish([f.coverage])
  const request = vi.spyOn(f.delivery.executor, 'request').mockImplementation(() => {})
  const detach = f.delivery.attachProjection(p.source)
  try {
    expect(
      request,
      'completed coverage belongs to its record finishing attempt',
    ).not.toHaveBeenCalled()
  } finally {
    request.mockRestore()
    await detach()
    await f.fixture.close()
  }
})

test('two dead-prefix projections adopt the durable cursor without retrying a stale previous cursor', async () => {
  const f = await setup()
  await f.plant([f.record], true)
  await f.cursor('001')
  const a = projection(f)
  const b = projection(f)
  const detachA = f.delivery.attachProjection(a.source)
  const detachB = f.delivery.attachProjection(b.source)
  const entered = defer<void>()
  const release = defer<void>()
  const held = withRegistryProtocolClaim({
    ...f,
    protocol: 'chat',
    work: async () => {
      entered.resolve()
      await release.promise
    },
  })
  try {
    await entered.promise
    f.delivery.activate()
    const dead = { ...f.coverage, prefix: [{ frame: f.record.frame, state: 'dead' as const }] }
    a.publish([dead])
    b.publish([dead])
    release.resolve()
    await held
    await vi.waitFor(() => {
      expect(a.source.coverage.committed).toHaveBeenCalledOnce()
      expect(b.source.coverage.committed).toHaveBeenCalledOnce()
    })
    expect(await f.capability.read(f.key.groupID, (r) => r.appCursor(1, 'chat'))).toBe('005')
    for (const p of [a, b]) {
      expect(p.source.coverage.capture([])[0]?.prefix).toEqual([])
      expect(p.source.committed).not.toHaveBeenCalled()
    }
  } finally {
    release.resolve()
    await held
    await detachA()
    await detachB()
    await f.fixture.close()
  }
})

test('dead-prefix maintenance cannot advance another protocol under its held claim', async () => {
  const f = await setup()
  const other = {
    ...f.record,
    frame: {
      ...f.record.frame,
      id: 'other-dead',
      protocol: 'other',
      topicID: 'other-topic',
      position: '006',
      procedure: 'other/posted',
    },
  }
  await f.plant([f.record, other], true)
  await f.cursor('001')
  const p = projection(f)
  const detach = f.delivery.attachProjection(p.source)
  const entered = defer<void>()
  const release = defer<void>()
  const held = withRegistryProtocolClaim({
    ...f,
    protocol: 'other',
    work: async () => {
      entered.resolve()
      await release.promise
    },
  })
  try {
    await entered.promise
    f.delivery.activate()
    p.publish([
      { ...f.coverage, prefix: [{ frame: f.record.frame, state: 'dead' }] },
      {
        ...f.coverage,
        topicID: other.frame.topicID,
        previous: null,
        through: other.frame.position,
        prefix: [{ frame: other.frame, state: 'dead' }],
      },
    ])
    await vi.waitFor(async () =>
      expect(await f.capability.read(f.key.groupID, (r) => r.appCursor(1, 'chat'))).toBe('005'),
    )
    expect(
      await f.capability.read(f.key.groupID, (r) => r.appCursor(1, other.frame.topicID)),
      'another protocol remains protected by its own claim',
    ).toBeNull()
    expect(p.source.coverage.committed).toHaveBeenCalledExactlyOnceWith(
      [f.record.frame.id],
      [expect.objectContaining({ topicID: 'chat' })],
    )
    release.resolve()
    await held
    await vi.waitFor(async () =>
      expect(
        await f.capability.read(f.key.groupID, (r) => r.appCursor(1, other.frame.topicID)),
      ).toBe('006'),
    )
  } finally {
    release.resolve()
    await held
    await detach()
    await f.fixture.close()
  }
})

test('r1 canonical finishing starts without an existing protocol task', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  const p = projection(f)
  p.publish([{ ...f.coverage, prefix: [{ frame: f.record.frame, state: 'pending' }] }])
  const detach = f.delivery.attachProjection(p.source)
  f.delivery.activate()
  try {
    await handlerCompletionForEntry(f).complete([f.record.frame.id])
    await vi.waitFor(() =>
      expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle.kind).toBe('settled'),
    )
    expect(p.source.committed).toHaveBeenCalledExactlyOnceWith([f.record.frame.id])
  } finally {
    f.controller.abort(new Error('witness ended'))
    await detach()
    await f.fixture.close()
  }
})

test('r2 waiting protocol polls initially if eligibility changes without a published wake', async () => {
  const f = await setup()
  f.detach()
  await f.plant([f.record])
  f.delivery.owner.register(f.record)
  let eligible = false
  const deliver = vi.fn(async () => {})
  const detach = f.legacy.attach(f.context, {
    prepare: async () => ({ remaining: 1 }),
    handoff: async () => {},
    completed: async () => {},
    owns: () => true,
    eligible: () => eligible,
    deliver,
  })
  const adapter = registryDeliveryAdapter(f.delivery)
  const claim = adapter.claim
  adapter.claim = async (protocol, work) => {
    const result = await claim(protocol, work)
    eligible = true // Deliberately omit a projection notification to exercise the bounded fallback.
    return result
  }
  const delays: Array<number | undefined> = []
  const waitingDelay = adapter.waitingDelay
  adapter.waitingDelay = (protocol) => {
    const delay = waitingDelay?.(protocol)
    delays.push(delay)
    return delay
  }
  f.delivery.activate()
  try {
    f.delivery.executor.request('chat', () => [])
    await vi.waitFor(() =>
      expect(
        f.delivery.owner.status(f.record.frame.id)?.lifecycle.kind,
        'eligible but undispatched work must retain its first poll',
      ).toBe('settled'),
    )
    expect(delays[0]).toBe(100)
    expect(deliver).toHaveBeenCalledOnce()
  } finally {
    f.controller.abort(new Error('witness ended'))
    adapter.claim = claim
    adapter.waitingDelay = waitingDelay
    detach()
    await f.fixture.close()
  }
})

test('r3 eligible undispatched work polls even without prior waiting membership', async () => {
  const f = await setup()
  f.detach()
  await f.plant([f.record])
  f.delivery.owner.register(f.record)
  let eligible = true
  const deliver = vi.fn(async () => {})
  const detach = f.legacy.attach(f.context, {
    prepare: async () => ({ remaining: 1 }),
    handoff: async () => {},
    completed: async () => {},
    owns: () => true,
    eligible: () => eligible,
    deliver,
  })
  const adapter = registryDeliveryAdapter(f.delivery)
  const claim = adapter.claim
  const snapshot = adapter.snapshot
  let first = true
  adapter.snapshot = async (protocol, known, read) => {
    const result = await snapshot(protocol, known, read)
    if (first) {
      first = false
      eligible = false // Available at snapshot, unavailable for candidate selection.
    }
    return result
  }
  adapter.claim = async (protocol, work) => {
    const result = await claim(protocol, work)
    eligible = true // Deliberately omit a projection notification to exercise the bounded fallback.
    return result
  }
  const delays: Array<number | undefined> = []
  const waitingDelay = adapter.waitingDelay
  adapter.waitingDelay = (protocol) => {
    const delay = waitingDelay?.(protocol)
    delays.push(delay)
    return delay
  }
  f.delivery.activate()
  try {
    f.delivery.executor.request('chat', () => [])
    await vi.waitFor(() =>
      expect(
        f.delivery.owner.status(f.record.frame.id)?.lifecycle.kind,
        'eligible but undispatched work must retain its first poll',
      ).toBe('settled'),
    )
    expect(delays[0]).toBe(100)
    expect(deliver).toHaveBeenCalledOnce()
  } finally {
    f.controller.abort(new Error('witness ended'))
    adapter.claim = claim
    adapter.snapshot = snapshot
    adapter.waitingDelay = waitingDelay
    detach()
    await f.fixture.close()
  }
})

test('r5 available undispatched work backs off to a bounded one-second poll', async () => {
  const f = await setup()
  f.delivery.owner.register(f.record)
  const adapter = registryDeliveryAdapter(f.delivery)
  try {
    expect(Array.from({ length: 7 }, () => adapter.waitingDelay?.('chat'))).toEqual([
      100, 200, 400, 800, 1000, 1000, 1000,
    ])
    f.delivery.setDispatcher(async () => {})
    expect(adapter.waitingDelay?.('chat')).toBe(100)
  } finally {
    f.controller.abort(new Error('witness ended'))
    f.detach()
    await f.fixture.close()
  }
})

test.each(['restored source', 'replacement'] as const)(
  'stored record keeps its retry policy through %s',
  async (route) => {
    const f = await setup()
    await f.plant([f.record])
    f.delivery.owner.register(f.record)
    const source = {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      completed: async () => {},
      deliver: async () => {},
      owns: (record: typeof f.record) => record.frame.id === f.record.frame.id,
      restored: (record: typeof f.record) => record.frame.id === f.record.frame.id,
    }
    let delivery = f.delivery
    let detach = () => {}
    try {
      // Establish stored provenance before failure, without consulting the retry selector.
      detach = f.legacy.attach(f.context, source)
      if (route === 'replacement') {
        f.controller.abort(new Error('replace stored record owner'))
        delivery = await replaceRegistryDeliveryForEntry({
          ...f,
          expected: f.delivery,
          capability: { ...f.capability, failureSignal: new AbortController().signal },
        })
      }
      const adapter = registryDeliveryAdapter(delivery)
      expect(adapter.dispatchRetry?.('chat'), 'saved records use the stored retry band').toEqual({
        initialMs: 100,
        maxMs: 15_000,
      })
      detach()
      expect(
        adapter.dispatchRetry?.('chat'),
        'detaching a projection cannot change record policy',
      ).toEqual({ initialMs: 100, maxMs: 15_000 })
      const live = {
        ...f.record,
        frame: { ...f.record.frame, id: 'fresh-live', protocol: 'other' },
      }
      delivery.owner.register(live)
      expect(
        adapter.dispatchRetry?.('other'),
        'fresh live protocols retain their live retry band',
      ).toEqual({ initialMs: 1000, maxMs: 60_000 })
      const earlier = {
        ...live,
        frame: { ...live.frame, id: 'earlier-live', protocol: 'chat', position: '002' },
      }
      delivery.owner.register(earlier)
      expect(
        adapter.dispatchRetry?.('chat'),
        'a stored successor cannot change the live head policy',
      ).toEqual({ initialMs: 1000, maxMs: 60_000 })
      delivery.owner.removeCommitted({
        key: f.key,
        ids: [earlier.frame.id],
        writeVersion: f.capability.writeVersion(f.key.groupID),
        reason: 'removed',
      })
      expect(adapter.dispatchRetry?.('chat'), 'the stored head retains its own retry band').toEqual(
        { initialMs: 100, maxMs: 15_000 },
      )
    } finally {
      detach()
      f.detach()
      await f.fixture.close()
    }
  },
)

test('dead-prefix advance fences start at its admitted completion read', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  const p = projection(f)
  const detach = f.delivery.attachProjection(p.source)
  p.publish([{ ...f.coverage, prefix: [{ frame: f.record.frame, state: 'dead' }] }])
  const run = f.capability.run
  const queued = vi.spyOn(f.capability, 'run').mockImplementationOnce(async (...args) => {
    await run(
      { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
      async (stores) => stores.incarnation(1).cursor.save('chat', '001'),
    )
    return run(...args)
  })
  try {
    await expect(
      registryDeliveryAdapter(f.delivery).snapshot('chat', [], 0),
      'a queued write before a non-consuming advance must not cause discovery backoff',
    ).resolves.toMatchObject({ pending: [f.record] })
    expect(p.source.coverage.committed).not.toHaveBeenCalled()
    expect(await f.pending.list()).toEqual([f.record])
  } finally {
    queued.mockRestore()
    await detach()
    f.detach()
    await f.fixture.close()
  }
})

test('first missing-record receipt batch shares the admitted pending snapshot', async () => {
  const f = await setup()
  await f.plant([f.record])
  f.delivery.owner.register(f.record)
  await handlerCompletionForGeneration({ ...f, delivery: f.delivery }).complete([f.record.frame.id])
  const read = f.capability.read
  const reads = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    await f.cursor('001')
    return read(groupID, work)
  })
  try {
    await expect(
      registryDeliveryAdapter(f.delivery).snapshot('chat', [f.record.frame.id], 0),
      'one queued write per admission cannot starve a budgeted receipt proof',
    ).resolves.toMatchObject({
      pending: [],
      absent: [{ id: f.record.frame.id, outcome: 'removed' }],
    })
    expect(reads).toHaveBeenCalledTimes(1)
  } finally {
    reads.mockRestore()
    f.detach()
    await f.fixture.close()
  }
})

test('dead-prefix advance rejects a write after its admitted read', async () => {
  const f = await setup()
  await f.plant([f.record])
  await f.cursor('001')
  const p = projection(f)
  const detach = f.delivery.attachProjection(p.source)
  p.publish([{ ...f.coverage, prefix: [{ frame: f.record.frame, state: 'dead' }] }])
  const run = f.capability.run
  const queued = vi.spyOn(f.capability, 'run').mockImplementationOnce(async (...args) => {
    try {
      return await run(...args)
    } finally {
      await run(
        { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
        async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
        async (stores) => stores.incarnation(1).cursor.save('chat', '001'),
      )
    }
  })
  try {
    await expect(
      registryDeliveryAdapter(f.delivery).snapshot('chat', [], 0),
      'a post-read write must still invalidate a non-consuming advance',
    ).rejects.toThrow('Delivery snapshot moved repeatedly')
    expect(p.source.coverage.committed).not.toHaveBeenCalled()
    expect(await f.pending.list()).toEqual([f.record])
  } finally {
    queued.mockRestore()
    await detach()
    f.detach()
    await f.fixture.close()
  }
})

test('later receipt batches make progress while each provider admission has another write', async () => {
  const f = await setup(2)
  const records = Array.from({ length: 7 }, (_, index) => ({
    ...f.record,
    frame: { ...f.record.frame, id: `missing-${index}`, position: `00${index}` },
  }))
  for (const record of records) f.delivery.owner.register(record)
  const entered = defer<void>()
  const release = defer<void>()
  const read = f.capability.read
  const scheduler = groupBatchFor(f.binding, f.key.groupID)
  const schedule = scheduler.schedule.bind(scheduler)
  let pendingSnapshot = false
  let charged = 0
  const budgets: Array<{ charged: number; lists: number; receipts: number }> = []
  const admissions = vi.spyOn(scheduler, 'schedule').mockImplementation((work) =>
    schedule({
      ...work,
      run: (budget) => {
        if (!work.source.includes('delivery-snapshot')) return work.run(budget)
        pendingSnapshot = true
        return work.run({
          ...budget,
          take() {
            const admitted = budget.take()
            if (admitted) charged++
            return admitted
          },
        })
      },
    }),
  )
  let roots = 0
  let writing = true
  const reads = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    if (writing) await f.cursor('001')
    roots++
    const batch = pendingSnapshot ? { charged, lists: 0, receipts: 0 } : undefined
    pendingSnapshot = false
    charged = 0
    if (batch) budgets.push(batch)
    const result = await read(groupID, (view) =>
      work({
        ...view,
        pendingFrames: async (...args) => {
          if (batch) batch.lists++
          return view.pendingFrames(...args)
        },
        appFrameDone: async (...args) => {
          if (batch) batch.receipts++
          return view.appFrameDone(...args)
        },
      }),
    )
    if (roots === 2) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  const arriving = { ...f.record, frame: { ...f.record.frame, id: 'arriving', position: '009' } }
  const snapshot = registryDeliveryAdapter(f.delivery).snapshot(
    'chat',
    records.map((r) => r.frame.id),
    f.delivery.owner.version(),
  )
  try {
    await entered.promise
    await f.plant([arriving])
    release.resolve()
    const result = await snapshot
    expect(writing, 'receipt progress cannot require writes to stop').toBe(true)
    expect(result.pending, 'a write during a later receipt batch is discovered').toEqual([arriving])
    expect(budgets.length).toBeGreaterThan(2)
    for (const [index, batch] of budgets.entries()) {
      expect(batch.lists, `snapshot root ${index + 1} reads one pending list`).toBe(1)
      expect(
        batch.charged,
        `snapshot root ${index + 1} charges its pending list and every receipt`,
      ).toBe(batch.lists + batch.receipts)
      expect(
        batch.lists + batch.receipts,
        `snapshot root ${index + 1} respects the two-unit budget`,
      ).toBeLessThanOrEqual(2)
    }
    expect(budgets[1]?.receipts, 'the interrupted batch reads a receipt').toBe(1)
    expect(budgets[2]?.receipts, 'the retried batch re-reads a charged receipt').toBe(1)
    admissions.mockRestore()
    f.delivery.owner.reconcile(result)
    const delivered = vi.fn(async () => {})
    f.delivery.setDispatcher(delivered)
    f.delivery.activate()
    f.delivery.executor.request('chat', () => [])
    await expect.poll(() => f.delivery.owner.isSettled(arriving.frame.id)).toBe(true)
    expect(delivered).toHaveBeenCalledExactlyOnceWith(arriving)
    expect(writing, 'delivery itself must progress under continued writes').toBe(true)
  } finally {
    writing = false
    release.resolve()
    await snapshot.catch(() => {})
    reads.mockRestore()
    admissions.mockRestore()
    f.controller.abort(new Error('witness ended'))
    f.detach()
    await f.fixture.close()
  }
})

test('settled identities are excluded from every receipt batch', async () => {
  const f = await setup(2)
  const records = Array.from({ length: 6 }, (_, index) => ({
    ...f.record,
    frame: { ...f.record.frame, id: `settled-${index}`, position: `00${index}` },
  }))
  for (const record of records) f.delivery.owner.register(record)
  f.delivery.owner.removeCommitted({
    key: f.key,
    ids: records.map((r) => r.frame.id),
    writeVersion: 0,
    reason: 'removed',
  })
  const receipts = vi.fn()
  const read = f.capability.read
  const reads = vi.spyOn(f.capability, 'read').mockImplementation((groupID, work) =>
    read(groupID, (view) =>
      work({
        ...view,
        appFrameDone: async (...args) => {
          receipts(args[1].id)
          return view.appFrameDone(...args)
        },
      }),
    ),
  )
  try {
    const result = await registryDeliveryAdapter(f.delivery).snapshot(
      'chat',
      records.map((r) => r.frame.id),
      f.delivery.owner.version(),
    )
    expect(result.absent, 'a batch boundary cannot change settled identity exclusion').toEqual([])
    expect(receipts).not.toHaveBeenCalled()
  } finally {
    reads.mockRestore()
    f.detach()
    await f.fixture.close()
  }
})

test.each(['register', 'attach'] as const)(
  'restored policy is classified at %s and survives immediate detach',
  async (when) => {
    const f = await setup()
    const source = {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      completed: async () => {},
      deliver: async () => {},
      owns: (record: typeof f.record) => record.frame.id === f.record.frame.id,
      restored: (record: typeof f.record) => record.frame.id === f.record.frame.id,
    }
    if (when === 'attach') f.delivery.owner.register(f.record)
    const detach = f.legacy.attach(f.context, source)
    if (when === 'register') f.delivery.owner.register(f.record)
    detach()
    const copy = vi.spyOn(f.delivery.owner, 'record')
    try {
      expect(registryDeliveryAdapter(f.delivery).dispatchRetry?.('chat')).toEqual({
        initialMs: 100,
        maxMs: 15_000,
      })
      expect(copy, 'policy selection must not copy live plaintext').not.toHaveBeenCalled()
    } finally {
      copy.mockRestore()
      f.detach()
      await f.fixture.close()
    }
  },
)

test('live rows retain the live retry band when a replacement hydrates durable pending', async () => {
  const f = await setup()
  await f.plant([f.record])
  f.delivery.owner.register(f.record)
  f.controller.abort(new Error('live service ended'))
  try {
    const replacement = await replaceRegistryDeliveryForEntry({
      ...f,
      expected: f.delivery,
      capability: { ...f.capability, failureSignal: new AbortController().signal },
    })
    expect(
      registryDeliveryAdapter(replacement).dispatchRetry?.('chat'),
      'durability does not turn a live record into a restored record',
    ).toEqual({ initialMs: 1000, maxMs: 60_000 })
    const fresh = openedDeliveryBinding(f.pending)
    if (!fresh) throw new Error('Missing replacement facade')
    const detach = fresh.attach(f.context, {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      completed: async () => {},
      deliver: async () => {},
      owns: () => true,
      restored: () => true,
    })
    expect(
      registryDeliveryAdapter(replacement).dispatchRetry?.('chat'),
      'restoring the replacement projection cannot reclassify a retained live row',
    ).toEqual({ initialMs: 1000, maxMs: 60_000 })
    detach()
    const copy = vi.spyOn(replacement.owner, 'record')
    registryDeliveryAdapter(replacement).dispatchRetry?.('chat')
    expect(copy, 'live retry selection cannot clone payloads').not.toHaveBeenCalled()
    copy.mockRestore()
  } finally {
    f.detach()
    await f.fixture.close()
  }
})

test.each([true, false])(
  'retry cadence belongs to the failing eligible record with stored head %s',
  async (storedHead) => {
    const f = await setup()
    const later = {
      ...f.record,
      frame: { ...f.record.frame, id: 'eligible-successor', position: '007' },
    }
    await f.plant([f.record, later])
    const failure = new Error('selected successor refused')
    f.detach()
    const detach = f.legacy.attach(f.context, {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      completed: async () => {},
      deliver: async () => {
        throw failure
      },
      owns: () => true,
      eligible: (record) => record.frame.id === later.frame.id,
      restored: (record) =>
        storedHead ? record.frame.id === f.record.frame.id : record.frame.id === later.frame.id,
    })
    f.delivery.owner.register(f.record)
    f.delivery.owner.register(later)
    vi.useFakeTimers()
    try {
      f.delivery.activate()
      f.delivery.executor.request('chat', () => [])
      await expect
        .poll(() => f.delivery.owner.status(later.frame.id)?.lifecycle, { interval: 0 })
        .toMatchObject({ failure: { error: failure } })
      const initial = storedHead ? 1000 : 100
      expect(f.delivery.owner.status(later.frame.id)?.lifecycle).toMatchObject({
        nextRetryAt: Date.now() + initial,
      })
      for (let attempt = 2; attempt <= 3; attempt++) {
        await vi.advanceTimersByTimeAsync(initial * 2 ** (attempt - 2))
        await expect
          .poll(() => f.delivery.owner.status(later.frame.id)?.lifecycle, { interval: 0 })
          .toMatchObject({ attempt, execution: 'backoff' })
        expect(
          f.delivery.owner.status(later.frame.id)?.lifecycle,
          'a different head cannot reset the selected record backoff',
        ).toMatchObject({ nextRetryAt: Date.now() + initial * 2 ** (attempt - 1) })
      }
      expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle).toMatchObject({
        attempt: 0,
        failure: null,
      })
    } finally {
      f.controller.abort(new Error('witness ended'))
      vi.useRealTimers()
      detach()
      f.detach()
      await f.fixture.close()
    }
  },
)

async function replaceProtectedService() {
  const f = await setup()
  const survivor = {
    ...f.record,
    frame: { ...f.record.frame, id: 'hydrated-survivor', protocol: 'independent' },
  }
  await f.plant([f.record, survivor])
  const pending = { ...f.pending }
  bindRegistryOpenedDelivery({ ...f, pending })
  const old = [openedDeliveryBinding(f.pending), openedDeliveryBinding(pending)]
  const primary = old[0]
  if (!primary?.completion || !old[1]?.completion) throw new Error('Missing old completion')
  const oldCompletion = primary.completion
  const resumedA = vi.fn()
  const noticesA = f.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resumedA(event.id)
  })
  const readA = vi.spyOn(f.capability, 'read')
  const rootA = vi.spyOn(f.capability, 'run')
  const claimA = vi.spyOn(registryDeliveryAdapter(f.delivery), 'claim')
  const completeA = vi.spyOn(oldCompletion, 'complete')
  const transactA = vi.spyOn(oldCompletion, 'transact')
  const callbackA = vi.fn()
  const attachmentA = vi.fn()
  let staleNotification = () => {}
  const sourceCallbacksA = {
    prepare: vi.fn(async () => ({ remaining: 0 })),
    handoff: vi.fn(async () => {}),
    completed: vi.fn(async () => {}),
    deliver: vi.fn(async () => {}),
    joinStarted: vi.fn(async () => {}),
    revoke: vi.fn(),
  }
  const unsubscribeA = vi.fn()
  const detach = primary.attach(f.context, {
    ...sourceCallbacksA,
    subscribeFinishChanges(listener) {
      attachmentA()
      staleNotification = listener
      return unsubscribeA
    },
  })
  const entered = defer<void>()
  const release = defer<void>()
  const committed = f.delivery.committed
  const obsoleteProof = () =>
    committed(
      {
        key: f.key,
        ids: [f.record.frame.id],
        writeVersion: f.capability.writeVersion(f.key.groupID),
      },
      [f.debt],
    )
  f.delivery.activate()
  f.delivery.owner.register(f.record)
  const failed = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
  if (!failed) throw new Error('Missing old failure attempt')
  const oldFailure = new Error('old record was already failing')
  f.delivery.owner.attemptFailed(failed, oldFailure, 0)
  const token = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
  if (!token) throw new Error('Missing admitted old attempt')
  const root = primary.claim(f.record, () =>
    oldCompletion.transact([f.record.frame.id], async () => {
      callbackA()
      entered.resolve()
      await release.promise
    }),
  )
  await entered.promise
  const independentEntered = defer<void>()
  const independentRelease = defer<void>()
  const independent = withRegistryProtocolClaim({
    ...f,
    protocol: 'independent-root',
    work: async () => {
      independentEntered.resolve()
      await independentRelease.promise
    },
  })
  await independentEntered.promise
  const terminal = new Error('capability A permanently aborted')
  f.controller.abort(terminal)
  const signalB = new AbortController().signal
  const base = f.fixture.entry()
  const capability = { ...base, failureSignal: signalB }
  const readB = vi.spyOn(capability, 'read')
  const rootB = vi.spyOn(capability, 'run')
  let ready = false
  const replacing = replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery })
  const concurrent = replaceRegistryDeliveryForEntry({ ...f, capability, expected: f.delivery })
  expect(concurrent, 'concurrent replacements coalesce on the same promise').toBe(replacing)
  void replacing.then(() => {
    ready = true
  })
  // A separate admitted protocol provides a scheduler barrier without a fixed sleep.
  await withRegistryProtocolClaim({ ...f, protocol: 'independent-barrier', work: async () => {} })
  expect(ready, 'replacement readiness must wait for the old protected root').toBe(false)
  expect(readB, 'B cannot read before A settles').not.toHaveBeenCalled()
  expect(rootB, 'B cannot start roots before A settles').not.toHaveBeenCalled()
  release.resolve()
  await root
  expect(ready, 'the independent protocol claim must also remain excluded').toBe(false)
  expect(readB, 'hydration waits for every admitted protocol claim').not.toHaveBeenCalled()
  independentRelease.resolve()
  await independent
  const replacement = await replacing
  expect(
    replacement.owner.record(survivor.frame.id),
    'publication includes newly hydrated rows',
  ).toEqual(survivor)
  const fresh = [openedDeliveryBinding(f.pending), openedDeliveryBinding(pending)]
  for (const [index, binding] of fresh.entries()) {
    expect(binding, `facade ${index} must be rebound`).not.toBe(old[index])
    expect(binding?.generation).toBe(replacement.generation)
    expect(binding?.failureSignal).toBe(signalB)
    expect(binding?.failureSignal?.aborted).toBe(false)
    expect(binding?.delivery?.owner).toBe(replacement.owner)
    expect(old[index]?.failureSignal).toBe(f.controller.signal)
    expect(old[index]?.failureSignal?.aborted).toBe(true)
    expect(old[index]?.delivery?.owner.isFailed()).toBe(true)
  }
  expect(f.delivery.owner.failure()?.error).toBe(terminal)
  expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle).toMatchObject({
    kind: 'active',
    failure: { error: oldFailure },
  })
  expect(
    resumedA,
    'replacement cannot resume the terminal old failure episode',
  ).not.toHaveBeenCalled()
  const resumedB = vi.fn()
  const noticesB = replacement.owner.subscribe((event) => {
    if (event.change === 'resumed') resumedB(event.id)
  })
  for (const spy of [
    readA,
    rootA,
    claimA,
    completeA,
    transactA,
    callbackA,
    attachmentA,
    ...Object.values(sourceCallbacksA),
    unsubscribeA,
  ])
    spy.mockClear()
  const revision = replacement.owner.version()
  const finishRevision = replacement.finishChanges.current()
  const cursor = await f.groups.ports(f.key).cursor.load('chat')
  const late = defer<void>()
  const obsolete = late.promise.then(() => {
    const error = new Error('obsolete A rejection')
    f.delivery.owner.attemptFailed(token, error, 0)
    expect(obsoleteProof).toThrow(DeliveryGenerationRetiredError)
    staleNotification()
  })
  late.resolve()
  await obsolete
  expect(
    replacement.owner.version(),
    'obsolete proof cannot follow the mutable registry slot',
  ).toBe(revision)
  expect(
    replacement.finishChanges.current(),
    'obsolete notification cannot change B subscriptions',
  ).toEqual(finishRevision)
  expect(
    await f.groups.ports(f.key).cursor.load('chat'),
    'obsolete callback cannot change B cursor',
  ).toBe(cursor)
  const zeroOldCalls = () => {
    for (const [name, spy] of Object.entries({
      readA,
      rootA,
      claimA,
      completeA,
      transactA,
      resumedA,
      callbackA,
      attachmentA,
      ...sourceCallbacksA,
      unsubscribeA,
    }))
      expect(spy, `${name} must stay zero after publication`).not.toHaveBeenCalled()
  }
  if (!fresh[0]?.completion) throw new Error('Missing fresh completion')
  await fresh[0].completion.complete([survivor.frame.id])
  await expect.poll(() => replacement.owner.isSettled(survivor.frame.id)).toBe(true)
  await replacement.executor.joinOwnership(replacement.executor.admitted())
  zeroOldCalls()
  return {
    ...f,
    old: old as Array<OpenedDeliveryBinding>,
    fresh: fresh as Array<OpenedDeliveryBinding>,
    replacement,
    capability,
    readB,
    rootB,
    zeroOldCalls,
    notifyA: staleNotification,
    async close() {
      noticesA.unsubscribe()
      noticesB.unsubscribe()
      detach()
      f.detach()
      await f.fixture.close()
    },
  }
}

test.each(['list', 'complete', 'claim', 'attach'] as const)(
  'replacement publishes fresh %s authority for every registered facade',
  async (method) => {
    const f = await replaceProtectedService()
    const callbacks = vi.fn(async () => {})
    const attachments = vi.fn()
    const source = {
      prepare: async () => ({ remaining: 0 }),
      handoff: async () => {},
      completed: async () => {},
      deliver: async () => {},
      subscribeFinishChanges: () => {
        attachments()
        return () => {}
      },
    }
    try {
      for (const [index, binding] of f.fresh.entries()) {
        await f.replacement.executor.joinOwnership(f.replacement.executor.admitted())
        const record = {
          ...f.record,
          frame: { ...f.record.frame, id: `facade-${index}`, position: `01${index}` },
        }
        await f.plant([record])
        f.readB.mockClear()
        f.rootB.mockClear()
        if (method === 'list') {
          await expect(binding.list(), `facade ${index} list must use B`).resolves.toEqual(
            expect.arrayContaining([record]),
          )
          expect(f.readB).toHaveBeenCalled()
        } else if (method === 'complete') {
          await expect(
            binding.complete(record.frame.id),
            `facade ${index} completion must use B`,
          ).resolves.toBeUndefined()
          expect(f.rootB).toHaveBeenCalled()
        } else if (method === 'claim') {
          const entered = defer<void>()
          const release = defer<void>()
          const held = withRegistryProtocolClaim({
            ...f,
            protocol: 'chat',
            work: async () => {
              entered.resolve()
              await release.promise
            },
          })
          await entered.promise
          const claiming = binding.claim(record, callbacks)
          await withRegistryProtocolClaim({
            ...f,
            protocol: 'separate-protocol',
            work: async () => {},
          })
          expect(
            f.readB,
            'the fresh facade must retain the shared protocol claim queue',
          ).not.toHaveBeenCalled()
          expect(callbacks).toHaveBeenCalledTimes(index)
          release.resolve()
          await held
          await expect(claiming, `facade ${index} claim must use B`).resolves.toBe(true)
          expect(f.readB).toHaveBeenCalled()
          expect(callbacks).toHaveBeenCalledTimes(index + 1)
        } else {
          let detach: (() => void) | undefined
          expect(() => {
            detach = binding.attach(f.context, source)
          }, `facade ${index} attachment must use B`).not.toThrow()
          expect(attachments).toHaveBeenCalledTimes(index + 1)
          if (!detach) throw new Error('Missing replacement attachment')
          detach()
        }
      }
      for (const binding of f.old) {
        if (method === 'attach')
          expect(() => binding.attach(f.context, source)).toThrow(DeliveryGenerationRetiredError)
        else if (method === 'claim')
          await expect(binding.claim(f.record, callbacks)).rejects.toBeInstanceOf(
            DeliveryGenerationRetiredError,
          )
        else if (method === 'complete')
          await expect(binding.complete(f.record.frame.id)).rejects.toBeInstanceOf(
            DeliveryGenerationRetiredError,
          )
        else await expect(binding.list()).rejects.toBeInstanceOf(DeliveryGenerationRetiredError)
      }
      expect(callbacks).toHaveBeenCalledTimes(method === 'claim' ? 2 : 0)
      expect(attachments).toHaveBeenCalledTimes(method === 'attach' ? 2 : 0)
      f.zeroOldCalls()
    } finally {
      await f.close()
    }
  },
)

test.each([0, 1])(
  'a reconstructed lane prepares and drains using only its replacement completion and signal (facade %s)',
  async (facade) => {
    const f = await replaceProtectedService()
    const { createAppLane } = await import('../../rpc/lib/app-lane.js')
    const { createDeliveryWalk } = await import('../../rpc/lib/delivery-walk.js')
    const { createFakeCrypto } = (await import(
      new URL('../../rpc/test/fixtures/fake-crypto.ts', import.meta.url).href
    )) as {
      createFakeCrypto(params: {
        epoch: number
        localDID: string
        pending: {
          persistOpened(state: Uint8Array, record: PendingAppFrame): Promise<void>
          list(): Promise<Array<PendingAppFrame>>
          complete(id: string): Promise<void>
        }
      }): GroupCrypto
    }
    const binding = f.fresh[facade]
    if (!binding?.completion) throw new Error('Missing rebound completion')
    const completion = binding.completion
    const delivered = vi.fn(async () => {})
    const record = {
      ...f.record,
      frame: { ...f.record.frame, id: 'replacement-lane', topicID: 'saved-lane', position: '009' },
    }
    await f.plant([record])
    const crypto = createFakeCrypto({
      epoch: 1,
      localDID: 'receiver',
      pending: { persistOpened: async () => {}, list: binding.list, complete: binding.complete },
    })
    const anchor = await crypto.exportSecret({ label: APP_TOPIC_LABEL })
    const handler = normaliseOpenedAppHandler({
      completion,
      openedDeliveryContext: f.context,
      deliver: {
        completion,
        openedDeliveryContext: f.context,
        deliver: (record) =>
          completion.transact([record.frame.id], async () => {
            await delivered()
          }),
      },
    })
    const attachments = vi.fn()
    const unsubscribeB = vi.fn()
    const lane = createAppLane({
      deliveryWalk: createDeliveryWalk(),
      groupKey: f.key,
      mux: {
        retainTopic() {},
        observeIngress() {
          return () => {}
        },
        onAppFetchAvailable() {
          return () => {}
        },
        async fetchTopic() {
          return { messages: [], head: null, oldest: null }
        },
      } as never,
      crypto,
      localDID: 'receiver',
      protocols: { chat: { posted: { type: 'event', data: { type: 'object' } } } },
      eventHandlers: new Map(),
      retentionSeconds: 60,
      appliedEpoch: () => 1,
      anchor: () => anchor,
      groupID: () => f.key.groupID,
      appCursorStore: f.groups.ports(f.key).cursor,
      completion,
      openedHandler: handler,
      claimOpened: binding.claim,
      openedFailureSignal: binding.failureSignal,
      deliveryOwner: f.replacement.owner,
      deliveryExecutor: f.replacement.executor,
    })
    const projection = {
      prepare: lane.prepareOpenedDrain,
      handoff: lane.handoffOpened,
      completed: lane.acknowledgeOpened,
      coverage: lane.completionCoverage,
      subscribeFinishChanges: lane.subscribeFinishChanges,
      owns: lane.owns,
      restored: lane.isRestored,
      eligible: lane.eligible,
      canDeliver: () => true,
      joinStarted: lane.joinOpenedOwnership,
      revoke: () => {},
    }
    const detach = binding.attach(f.context, {
      ...projection,
      handler,
      subscribeFinishChanges(listener) {
        attachments()
        const unsubscribe = projection.subscribeFinishChanges(listener)
        return () => {
          unsubscribeB()
          unsubscribe()
        }
      },
    })
    const retryError = new Error('B removal prepare failed')
    const run = f.fixture.entry().run
    let blocked = true
    let successfulRoots = 0
    f.rootB.mockImplementation((...args) => {
      if (blocked) return Promise.reject(retryError)
      successfulRoots++
      return run(...args)
    })
    try {
      await f.replacement.executor.joinOwnership(f.replacement.executor.admitted())
      const slot = registryDeliverySlot(f.binding, f.key)
      expect(slot.sources.size, 'the stale notification must face an attached B projection').toBe(1)
      const sources = [...slot.sources]
      const version = f.replacement.owner.version()
      const revision = f.replacement.finishChanges.current()
      const cursor = await f.groups.ports(f.key).cursor.load(record.frame.topicID)
      const releaseNotice = defer<void>()
      const notice = releaseNotice.promise.then(f.notifyA)
      releaseNotice.resolve()
      await notice
      expect(f.replacement.owner.version(), 'stale A notification cannot change B state').toBe(
        version,
      )
      expect(
        f.replacement.finishChanges.current(),
        'stale A notification cannot revise B coverage',
      ).toEqual(revision)
      expect([...slot.sources], 'stale A notification cannot change B source membership').toEqual(
        sources,
      )
      expect(unsubscribeB, 'stale A notification cannot unsubscribe B').not.toHaveBeenCalled()
      expect(attachments, 'stale A notification cannot reattach B').toHaveBeenCalledOnce()
      expect(
        await f.groups.ports(f.key).cursor.load(record.frame.topicID),
        'stale A notification cannot change B cursor',
      ).toBe(cursor)
      f.zeroOldCalls()
      await lane.restore([record])
      await lane.prepareOpenedDrain()
      await expect(lane.completeOpened()).rejects.toBe(retryError)
      await expect.poll(() => f.replacement.owner.failure()?.error).toBe(retryError)
      expect(
        binding.failureSignal?.aborted,
        'classification observes B, whose signal stays healthy',
      ).toBe(false)
      blocked = false
      f.replacement.executor.retryNow('chat')
      await vi.waitFor(() => lane.completeOpened(), { timeout: 3000 })
      await lane.idle()
      expect(delivered).toHaveBeenCalledTimes(1)
      expect(attachments).toHaveBeenCalledOnce()
      const scope = f.replacement.owner.scope([], ['chat'])
      f.replacement.owner.seal(scope)
      await expect(
        f.replacement.owner.join(scope),
        'a fresh live join is healthy',
      ).resolves.toBeUndefined()
      f.zeroOldCalls()
      expect(f.readB).toHaveBeenCalled()
      expect(successfulRoots, 'B must execute a successful provider root').toBeGreaterThan(0)
      expect(f.rootB).toHaveBeenCalled()
    } finally {
      blocked = false
      f.rootB.mockImplementation(run)
      lane.dispose()
      detach()
      lane.releaseOpened()
      await f.close()
    }
  },
)

test.each(['empty', 'successor'] as const)(
  'successful inventory reconciles every unindexed active ID with a %s snapshot',
  async (route) => {
    const f = await setup()
    const error = new Error('unindexed retained failure')
    f.delivery.owner.register(f.record)
    const token = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
    if (!token) throw new Error('Missing attempt')
    f.delivery.owner.attemptFailed(token, error, 0)
    const resumed = vi.fn()
    const subscription = f.delivery.owner.subscribe((event) => {
      if (event.change === 'resumed') resumed(event.id)
    })
    const successor = {
      ...f.record,
      frame: { ...f.record.frame, id: 'inventory-successor', position: '009' },
    }
    if (route === 'successor') await f.plant([successor])
    try {
      await registryDeliveryAdapter(f.delivery).snapshot(
        'kumiai/internal/delivery-inventory/v1',
        [],
        f.delivery.owner.version(),
      )
      expect(
        f.delivery.owner.isSettled(f.record.frame.id),
        'the successful full snapshot reconciles absent owner IDs immediately',
      ).toBe(true)
      expect(resumed).toHaveBeenCalledExactlyOnceWith(f.record.frame.id)
      if (route === 'successor')
        expect(f.delivery.owner.record(successor.frame.id)).toEqual(successor)
      expect(f.delivery.owner.failure()).toBeNull()
    } finally {
      subscription.unsubscribe()
      f.detach()
      await f.fixture.close()
    }
  },
)

test('a stale snapshot cannot reconcile a record registered and failed after its read', async () => {
  const f = await setup()
  try {
    const adapter = registryDeliveryAdapter(f.delivery)
    const before = await adapter.snapshot('chat', [], f.delivery.owner.version())
    f.delivery.owner.register(f.record)
    const attempt = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
    if (!attempt) throw new Error('Missing fresh attempt')
    const failure = new Error('failure after the snapshot read')
    f.delivery.owner.attemptFailed(attempt, failure, 1000)
    f.delivery.owner.reconcile(before)
    expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle).toMatchObject({
      kind: 'active',
      failure: { error: failure },
    })
    await f.plant([f.record])
    const after = await adapter.snapshot('chat', [f.record.frame.id], f.delivery.owner.version())
    expect(after.read, 'successive reads carry increasing owner revisions').toBeGreaterThan(
      before.read,
    )
    f.delivery.owner.reconcile(after)
    expect(f.delivery.owner.failure()?.error, 'read recovery cannot clear a record failure').toBe(
      failure,
    )
  } finally {
    f.detach()
    await f.fixture.close()
  }
})

test('an empty inventory discharges dispatch without erasing removed-row finish debt', async () => {
  const f = await setup()
  await f.cursor('001')
  const failure = new Error('removed row still owes coverage')
  f.delivery.owner.completionCommitted(
    { key: f.key, ids: [f.debt.id], writeVersion: f.capability.writeVersion(f.key.groupID) },
    [f.debt],
  )
  const token = f.delivery.owner.beginFinish(f.debt.id)
  if (!token) throw new Error('Missing finish attempt')
  f.delivery.owner.finishFailed(token, failure, 100)
  const resumed = vi.fn()
  const observation = f.delivery.owner.subscribe((event) => {
    if (event.change === 'resumed') resumed()
  })
  try {
    await registryDeliveryAdapter(f.delivery).snapshot(
      'kumiai/internal/delivery-inventory/v1',
      [],
      f.delivery.owner.version(),
    )
    expect(f.delivery.owner.status(f.debt.id)?.lifecycle).toMatchObject({
      kind: 'active',
      phase: 'finishing',
      failure: { error: failure },
    })
    expect(f.delivery.owner.finishDebt(f.debt.id)).toEqual(f.debt)
    expect(resumed).not.toHaveBeenCalled()
  } finally {
    observation.unsubscribe()
    f.detach()
    await f.fixture.close()
  }
})

test('a row removed after its receipt batch retains captured finish debt in the final snapshot', async () => {
  const f = await setup(2)
  await f.plant([f.record])
  await f.cursor('001')
  const p = projection(f)
  p.publish([f.coverage])
  const detach = f.delivery.attachProjection(p.source)
  const error = new Error('dispatch failed before external completion')
  f.delivery.setDispatcher(async () => {
    throw error
  })
  f.delivery.activate()
  const records = [
    f.record,
    ...Array.from({ length: 5 }, (_, index) => ({
      ...f.record,
      frame: { ...f.record.frame, id: `receipt-suffix-${index}`, position: `01${index}` },
    })),
  ]
  for (const record of records) f.delivery.owner.register(record)
  const token = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
  if (!token) throw new Error('Missing dispatch attempt')
  await expect(registryDeliveryAdapter(f.delivery).deliver(f.record)).rejects.toBe(error)
  f.delivery.owner.attemptFailed(token, error, 1000)
  await detach()
  const entered = defer<void>()
  const release = defer<void>()
  const read = f.capability.read
  let roots = 0
  const reading = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    const root = ++roots
    const result = await read(groupID, work)
    if (root === 2) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  const snapshot = registryDeliveryAdapter(f.delivery).snapshot(
    'chat',
    records.map((record) => record.frame.id),
    f.delivery.owner.version(),
  )
  try {
    await entered.promise
    await f.capability.run(
      { groupID: f.key.groupID, mutationID: crypto.randomUUID() },
      async (reads) => ({ expected: await reads.lifetime(), value: undefined }),
      async (stores) => stores.incarnation(1).pending.complete([f.record.frame.id]),
    )
    release.resolve()
    f.delivery.owner.reconcile(await snapshot)
    expect(
      f.delivery.owner.status(f.record.frame.id)?.lifecycle,
      'a later batch cannot erase an earlier row’s finish debt',
    ).toMatchObject({ kind: 'active', phase: 'finishing', failure: { error } })
    expect(
      f.delivery.owner.finishDebt(f.record.frame.id)?.coverage.map((coverage) => coverage.through),
    ).toEqual(['005'])
    expect(await f.capability.read(f.key.groupID, (reads) => reads.appCursor(1, 'chat'))).toBe(
      '001',
    )
  } finally {
    release.resolve()
    await snapshot.catch(() => {})
    reading.mockRestore()
    f.controller.abort(new Error('witness ended'))
    f.detach()
    await f.fixture.close()
  }
})

test('a snapshot admitted before dispatch cannot publish completion from newer attempt data', async () => {
  const f = await setup()
  f.delivery.activate()
  const failure = new Error('newer attempt failed')
  f.delivery.setDispatcher(async () => {
    throw failure
  })
  const entered = defer<void>()
  const release = defer<void>()
  const read = f.capability.read
  const reading = vi.spyOn(f.capability, 'read').mockImplementationOnce(async (groupID, work) => {
    const result = await read(groupID, work)
    entered.resolve()
    await release.promise
    return result
  })
  const snapshot = registryDeliveryAdapter(f.delivery).snapshot(
    'chat',
    [f.record.frame.id],
    f.delivery.owner.version(),
  )
  try {
    await entered.promise
    f.delivery.owner.register(f.record)
    const token = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
    if (!token) throw new Error('Missing newer attempt')
    await expect(registryDeliveryAdapter(f.delivery).deliver(f.record)).rejects.toBe(failure)
    f.delivery.owner.attemptFailed(token, failure, 1000)
    release.resolve()
    f.delivery.owner.reconcile(await snapshot)
    expect(
      f.delivery.owner.status(f.record.frame.id)?.lifecycle,
      'an older read cannot convert newer dispatch data to completion proof',
    ).toMatchObject({ kind: 'active', phase: 'dispatching', failure: { error: failure } })
    expect(f.delivery.owner.finishDebt(f.record.frame.id)).toBeNull()
  } finally {
    release.resolve()
    await snapshot.catch(() => {})
    reading.mockRestore()
    f.controller.abort(new Error('witness ended'))
    f.detach()
    await f.fixture.close()
  }
})

test('inventory keeps the stored dispatcher while another protocol is being discovered', async () => {
  const f = await setup()
  const cold = {
    ...f.record,
    frame: { ...f.record.frame, id: 'newly-discovered-other', protocol: 'other' },
  }
  await f.plant([cold])
  f.delivery.owner.register(f.record)
  const token = f.delivery.owner.beginDispatch(f.record.frame.id, () => true)
  if (!token) throw new Error('Missing previous attempt')
  const failure = new Error('previous protocol failed before inventory')
  f.delivery.owner.attemptFailed(token, failure, 0)
  const deliver = vi.fn(async () => {})
  f.delivery.setDispatcher(deliver)
  f.delivery.executor.request('chat', () => [])
  f.delivery.activate()
  try {
    await expect(joinRegistryStoredDelivery(f.delivery)).rejects.toBe(failure)
    await expect.poll(() => f.delivery.owner.isSettled(cold.frame.id)).toBe(true)
    expect(
      deliver,
      'settling the old protocol cannot release a dispatcher owed by the same inventory',
    ).toHaveBeenCalledExactlyOnceWith(cold)
  } finally {
    f.controller.abort(new Error('witness ended'))
    f.detach()
    await f.fixture.close()
  }
})

test('a row present in an earlier receipt batch settles as delivered after its durable done receipt', async () => {
  const f = await setup(2)
  await f.plant([f.record])
  const records = [
    f.record,
    ...Array.from({ length: 5 }, (_, index) => ({
      ...f.record,
      frame: { ...f.record.frame, id: `late-done-${index}`, position: `01${index}` },
    })),
  ]
  for (const record of records) f.delivery.owner.register(record)
  const entered = defer<void>()
  const release = defer<void>()
  const receipts = vi.fn()
  const read = f.capability.read
  let roots = 0
  const reading = vi.spyOn(f.capability, 'read').mockImplementation(async (groupID, work) => {
    const root = ++roots
    const result = await read(groupID, (view) =>
      work({
        ...view,
        appFrameDone: async (...args) => {
          receipts(args[1].id)
          return view.appFrameDone(...args)
        },
      }),
    )
    if (root === 2) {
      entered.resolve()
      await release.promise
    }
    return result
  })
  const snapshot = registryDeliveryAdapter(f.delivery).snapshot(
    'chat',
    records.map((record) => record.frame.id),
    f.delivery.owner.version(),
  )
  try {
    await entered.promise
    expect(receipts, 'the first batch saw the row present').not.toHaveBeenCalledWith(
      f.record.frame.id,
    )
    const id = crypto.randomUUID()
    const drop = {
      frameID: f.record.frame.id,
      topicID: f.record.frame.topicID,
      position: f.record.frame.position,
    }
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
    expect(await read(f.key.groupID, (view) => view.appFrameDone(1, f.record.frame))).toEqual({
      ...drop,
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
    release.resolve()
    const result = await snapshot
    expect(result.absent).toContainEqual({ id: f.record.frame.id, outcome: 'delivered' })
    expect(receipts, 'every late absence needs an accepted receipt read').toHaveBeenCalledWith(
      f.record.frame.id,
    )
    f.delivery.owner.reconcile(result)
    expect(f.delivery.owner.status(f.record.frame.id)?.lifecycle).toEqual({
      kind: 'settled',
      outcome: 'delivered',
    })
  } finally {
    release.resolve()
    await snapshot.catch(() => {})
    reading.mockRestore()
    f.detach()
    await f.fixture.close()
  }
})

test('a one-unit snapshot budget admits its list and receipt in separate turns', async () => {
  const f = await setup(1)
  f.delivery.owner.register(f.record)
  const scheduler = groupBatchFor(f.binding, f.key.groupID)
  const schedule = scheduler.schedule.bind(scheduler)
  const charges: Array<number> = []
  const scheduled = vi.spyOn(scheduler, 'schedule').mockImplementation((work) =>
    schedule({
      ...work,
      run: (budget) => {
        const index = charges.push(0) - 1
        return work.run({
          ...budget,
          take() {
            const granted = budget.take()
            if (granted) charges[index] = (charges[index] ?? 0) + 1
            return granted
          },
        })
      },
    }),
  )
  const read = f.capability.read
  const receipts = vi.fn()
  const reading = vi.spyOn(f.capability, 'read').mockImplementation((groupID, work) =>
    read(groupID, (view) =>
      work({
        ...view,
        appFrameDone: async (...args) => {
          receipts(...args)
          return view.appFrameDone(...args)
        },
      }),
    ),
  )
  try {
    await expect(
      registryDeliveryAdapter(f.delivery).snapshot(
        'chat',
        [f.record.frame.id],
        f.delivery.owner.version(),
      ),
    ).resolves.toMatchObject({
      pending: [],
      absent: [{ id: f.record.frame.id, outcome: 'removed' }],
    })
    expect(charges, 'both reads need a charged one-unit admission').toEqual([1, 1])
    expect(reading).toHaveBeenCalledTimes(1)
    expect(receipts).toHaveBeenCalledExactlyOnceWith(1, f.record.frame)
  } finally {
    scheduled.mockRestore()
    reading.mockRestore()
    f.detach()
    await f.fixture.close()
  }
})

test('registry finishing retry deadlines double from one hundred milliseconds to fifteen seconds', async () => {
  const f = await setup()
  await f.done()
  f.delivery.activate()
  const owner = f.delivery.owner
  owner.register(f.record)
  owner.completionCommitted({ key: f.key, ids: [f.record.frame.id], writeVersion: 1 }, [f.debt])
  const error = new Error('finishing provider refused')
  const adapter = registryDeliveryAdapter(f.delivery)
  const finish = vi.spyOn(adapter, 'finish').mockRejectedValue(error)
  const deltas: Array<number> = []
  const finishFailed = owner.finishFailed
  const observation = vi.spyOn(owner, 'finishFailed').mockImplementation((...args) => {
    finishFailed(...args)
    const work = owner.status(args[0].id)?.lifecycle
    if (work?.kind === 'active' && work.nextRetryAt !== null)
      deltas.push(work.nextRetryAt - Date.now())
  })
  vi.useFakeTimers()
  try {
    f.delivery.executor.request('chat', () => [])
    const expected = [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000]
    for (let index = 0; index < expected.length; index++) {
      await vi.waitFor(() => expect(deltas).toHaveLength(index + 1))
      expect(deltas[index], 'registry executor must preserve the finishing retry band').toBe(
        expected[index],
      )
      expect(owner.finishDebt(f.record.frame.id)?.id).toBe(f.record.frame.id)
      if (index + 1 < expected.length) {
        const work = owner.status(f.record.frame.id)?.lifecycle
        if (work?.kind !== 'active' || work.nextRetryAt === null)
          throw new Error('Missing deadline')
        await vi.advanceTimersByTimeAsync(work.nextRetryAt - Date.now())
      }
    }
  } finally {
    observation.mockRestore()
    f.controller.abort(new Error('witness ended'))
    finish.mockRestore()
    vi.useRealTimers()
    await f.fixture.close()
  }
})

test('repeated projection detach shares its ownership join and revokes once', async () => {
  const f = await setup()
  const p = projection(f)
  const started = defer<void>()
  vi.mocked(p.source.joinStarted).mockImplementation(() => started.promise)
  const detach = f.delivery.attachProjection(p.source)
  try {
    const first = detach()
    const second = detach()
    expect(second).toBe(first)
    expect(p.source.revoke).toHaveBeenCalledTimes(1)
    expect(p.source.joinStarted).toHaveBeenCalledTimes(1)
    started.resolve()
    await first
    await detach()
    expect(p.source.revoke).toHaveBeenCalledTimes(1)
  } finally {
    started.resolve()
    await detach()
    f.detach()
  }
})
