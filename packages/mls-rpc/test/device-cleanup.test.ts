import { afterEach, beforeEach, expect, test, vi } from 'vitest'

import { deviceEntryCapability } from '../src/device-entry-capability.js'
import type { HubCleanupRow } from '../src/persistence-types.js'
import { deviceCleanupFixture } from './fixtures/device-cleanup.js'
import { installSeed, makeStorageSeed, nextChange } from './fixtures/storage-seed.js'

const fixtures: Array<Awaited<ReturnType<typeof deviceCleanupFixture>>> = []
async function setup() {
  const fixture = await deviceCleanupFixture()
  fixtures.push(fixture)
  return fixture
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] })
  vi.setSystemTime(2_000_000_000_000)
})
afterEach(async () => {
  for (const fixture of fixtures.splice(0)) await fixture.close()
  vi.useRealTimers()
})

test('cleanup retry and throws retain debt with capped backoff', async () => {
  const fixture = await setup()
  const worker = fixture.worker()
  fixture.reply(async () => {
    if (fixture.calls.length % 2 === 0) throw new Error('cleanup backend unavailable')
    return 'retry'
  })
  await worker.runOnce()
  expect(fixture.calls).toHaveLength(1)
  for (const delay of [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000]) {
    const count = fixture.calls.length
    await vi.advanceTimersByTimeAsync(delay - 1)
    await fixture.flushReady()
    expect(fixture.calls, `no retry before ${delay} ms`).toHaveLength(count)
    expect(await fixture.rows()).toEqual([fixture.debt])
    await vi.advanceTimersByTimeAsync(1)
    await fixture.flushReady()
    expect(fixture.calls, `one retry at ${delay} ms`).toHaveLength(count + 1)
    expect(await fixture.rows()).toEqual([fixture.debt])
  }
  await worker.stop()
  await fixture.worker(fixture.reconstruct()).runOnce()
  expect(fixture.calls).toHaveLength(10)
})

test('cleanup removes only confirmed removed or expired rows', async () => {
  const fixture = await setup()
  const debts: Array<HubCleanupRow> = ['removed', 'expired', 'retry', 'throw'].map((id) => ({
    ...fixture.debt,
    id,
  }))
  await fixture.write(async (stores) => {
    await stores.cleanup.remove(fixture.debt.id)
    for (const row of debts) await stores.cleanup.put(row)
  })
  const groupBefore = fixture.db.snapshot(fixture.seed.key.groupID)
  const receiptBefore = fixture.db.snapshot()['device-receipt']
  const keysBefore = fixture.db.snapshot()['device-package']
  fixture.reply(async (row) => {
    if (row.id === 'throw') throw new Error('adapter failed')
    if (row.id === 'removed') row.ref = 'adapter mutated its input'
    if (row.id === 'removed' || row.id === 'expired') return row.id
    return 'retry'
  })
  const worker = fixture.worker()
  await worker.runOnce()
  expect(
    await fixture.rows(),
    'confirmed replies remove debt despite adapter input mutation',
  ).toEqual(debts.filter((row) => ['retry', 'throw'].includes(row.id)))
  await worker.runOnce()
  expect(fixture.calls.map((row) => row.id)).toEqual(['expired', 'removed', 'retry', 'throw'])
  expect(fixture.db.snapshot()['device-receipt']).toEqual(receiptBefore)
  expect(fixture.db.snapshot()['device-package']).toEqual(keysBefore)
  expect(await fixture.receipt()).toEqual({ groupID: fixture.seed.key.groupID })
  expect(fixture.db.snapshot(fixture.seed.key.groupID)).toEqual(groupBefore)
  expect(await fixture.persistence.groups.loadState(fixture.seed.key)).toMatchObject({
    deleted: false,
    terminal: false,
  })
})

test('cleanup expiry uses seconds at the exact boundary', async () => {
  const fixture = await setup()
  const debt = { ...fixture.debt, notAfter: Date.now() / 1000 + 1 }
  await fixture.write((stores) => stores.cleanup.put(debt))
  const worker = fixture.worker()
  vi.setSystemTime(debt.notAfter * 1000 - 1)
  await worker.runOnce()
  expect(await fixture.rows(), 'not expired one millisecond before boundary').toEqual([debt])
  expect(fixture.calls).toHaveLength(1)
  vi.setSystemTime(debt.notAfter * 1000)
  await worker.runOnce()
  expect(await fixture.rows(), 'expiry removes debt at the seconds boundary').toEqual([])
  expect(fixture.calls, 'expiry needs no adapter invocation').toHaveLength(1)
  expect(await fixture.receipt()).toEqual({ groupID: debt.groupID })

  await fixture.write((stores) => stores.cleanup.put(debt))
  const transition = vi.spyOn(fixture.persistence, 'transition')
  transition.mockRejectedValueOnce(new Error('expired debt removal backend failure'))
  await worker.runOnce()
  expect(await fixture.rows()).toEqual([debt])
  await worker.runOnce()
  expect(transition, 'expired removal failures also respect backoff').toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(999)
  await fixture.flushReady()
  expect(transition).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(1)
  await fixture.flushReady()
  expect(transition).toHaveBeenCalledTimes(2)
  expect(await fixture.rows()).toEqual([])
  expect(fixture.calls).toHaveLength(1)
})

test('unsupported cleanup parks until expiry or reconstruction', async () => {
  const fixture = await setup()
  const debt = { ...fixture.debt, notAfter: Date.now() / 1000 + 120 }
  await fixture.write((stores) => stores.cleanup.put(debt))
  fixture.reply(async () => 'unsupported')
  const worker = fixture.worker()
  await worker.runOnce()
  expect(await fixture.rows(), 'unsupported retains the exact debt').toEqual([debt])
  for (let round = 0; round < 3; round++) {
    worker.kick()
    await worker.runOnce()
    await vi.advanceTimersByTimeAsync(10_000)
    await fixture.flushReady()
  }
  expect(fixture.calls, 'unsupported is parked before expiry').toHaveLength(1)
  await worker.stop()
  const reconstructed = fixture.reconstruct()
  const restarted = fixture.worker(reconstructed)
  await restarted.runOnce()
  expect(fixture.calls, 'reconstruction retries unsupported once').toHaveLength(2)
  await vi.advanceTimersByTimeAsync(90_000)
  await fixture.flushReady()
  const capability = deviceEntryCapability(reconstructed)
  if (capability === null) throw new Error('Missing device Read')
  expect(await capability.read((stores) => stores.cleanup.list())).toEqual([])
  expect(fixture.calls).toHaveLength(2)

  for (const response of ['unsupported', 'retry'] as const) {
    for (const afterBoundary of [0, 1]) {
      const crossing = await setup()
      const expiring = { ...crossing.debt, notAfter: Date.now() / 1000 + 1 }
      await crossing.write((stores) => stores.cleanup.put(expiring))
      const paused = crossing.pause()
      const cleaning = crossing.worker().runOnce()
      try {
        await paused.entered
        vi.setSystemTime(expiring.notAfter * 1000 + afterBoundary)
        paused.release(response)
        await cleaning
        expect(
          await crossing.rows(),
          `expiry wins over ${response} response at boundary plus ${afterBoundary} ms`,
        ).toEqual([])
        expect(crossing.calls, 'crossing expiry needs no second adapter invocation').toHaveLength(1)
        expect(await crossing.receipt()).toEqual({ groupID: expiring.groupID })
      } finally {
        paused.release(response)
        await cleaning
      }
    }
  }

  const failedRemoval = await setup()
  const expiring = { ...failedRemoval.debt, notAfter: Date.now() / 1000 + 1 }
  await failedRemoval.write((stores) => stores.cleanup.put(expiring))
  const paused = failedRemoval.pause()
  const retrying = failedRemoval.worker()
  const cleaning = retrying.runOnce()
  try {
    await paused.entered
    const transition = vi.spyOn(failedRemoval.persistence, 'transition')
    transition.mockRejectedValueOnce(new Error('expired deletion temporarily unavailable'))
    vi.setSystemTime(expiring.notAfter * 1000)
    paused.release('unsupported')
    await cleaning
    expect(await failedRemoval.rows(), 'failed expiry deletion retains debt').toEqual([expiring])
    expect(transition, 'expiry attempts deletion after unsupported response').toHaveBeenCalledTimes(
      1,
    )
    await retrying.runOnce()
    await vi.advanceTimersByTimeAsync(999)
    await failedRemoval.flushReady()
    expect(transition, 'failed deletion has its own initial backoff').toHaveBeenCalledTimes(1)
    await vi.advanceTimersByTimeAsync(1)
    await failedRemoval.flushReady()
    expect(await failedRemoval.rows(), 'expiry deletion retries rather than parking').toEqual([])
    expect(transition).toHaveBeenCalledTimes(2)
    expect(failedRemoval.calls, 'deletion retry invokes no adapter').toHaveLength(1)
  } finally {
    paused.release('unsupported')
    await cleaning
  }
})

test('concurrent cleanup kicks coalesce per device', async () => {
  const fixture = await setup()
  const pause = fixture.pause()
  const worker = fixture.worker()
  const alias = fixture.worker(fixture.alias())
  const capability = deviceEntryCapability(fixture.persistence)
  if (capability === null) throw new Error('Missing device Read')
  const reads = vi.spyOn(capability, 'read')
  const pending: Array<Promise<void>> = [worker.runOnce()]
  try {
    await pause.entered
    for (let count = 0; count < 20; count++) {
      worker.kick()
      alias.kick()
      pending.push(worker.runOnce(), alias.runOnce())
    }
    await fixture.flushReady()
    expect(fixture.calls, 'one invocation for the selected row').toHaveLength(1)
    expect(fixture.maxActive, 'one active pass across coordinator aliases').toBe(1)
    await fixture.write((stores) =>
      stores.cleanup.put({ ...fixture.debt, id: 'late-cleanup-debt' }),
    )
    alias.kick()
    pause.release()
    await Promise.all(pending)
    expect(
      reads,
      'many active triggers coalesce into one fresh follow-up pass',
    ).toHaveBeenCalledTimes(2)
    expect(
      await fixture.rows(),
      'late kick cleans newly inserted debt without another trigger',
    ).toEqual([])
    expect(
      fixture.calls.map((row) => row.id),
      'each debt is selected once',
    ).toEqual([fixture.debt.id, 'late-cleanup-debt'])
    expect(fixture.maxActive, 'follow-up passes retain maximum concurrency one').toBe(1)
  } finally {
    pause.release()
    await Promise.all(pending)
  }
  expect(fixture.calls).toHaveLength(2)
  expect(await fixture.rows()).toEqual([])
})

test('live cleanup alias requests survive cancellation of the active worker', async () => {
  for (const trigger of ['runOnce', 'kick'] as const) {
    for (const cancellation of ['stop', 'abort'] as const) {
      for (const order of ['after', 'before'] as const) {
        const fixture = await setup()
        const pause = fixture.pause()
        const workerA = fixture.worker()
        const workerB = fixture.worker(fixture.alias())
        const running = workerA.runOnce()
        const pending: Array<Promise<unknown>> = [running]
        const scenario = `${trigger}/${cancellation}/${order}`
        let stopped = false
        function cancel() {
          if (cancellation === 'abort') workerA.controller.abort()
          else
            pending.push(
              workerA.stop().then(() => {
                stopped = true
              }),
            )
        }
        try {
          await pause.entered
          await fixture.write((stores) =>
            stores.cleanup.put({
              ...fixture.debt,
              id: 'live-alias-debt',
            }),
          )
          const oldTransitions = vi.spyOn(fixture.persistence, 'transition')
          if (order === 'before') cancel()
          if (trigger === 'runOnce') pending.push(workerB.runOnce())
          else workerB.kick()
          if (order === 'after') cancel()
          await fixture.flushReady()
          expect(workerB.calls, `${scenario}: alias waits for the active pass`).toHaveLength(0)
          if (cancellation === 'stop')
            expect(stopped, `${scenario}: stop joins the started adapter`).toBe(false)
          pause.release('removed')
          await Promise.all(pending)
          await fixture.flushReady()
          expect(
            await fixture.rows(),
            `${scenario}: live alias cleans debt without another trigger`,
          ).toEqual([])
          expect(
            workerA.calls,
            `${scenario}: cancelled worker makes no further adapter calls`,
          ).toHaveLength(1)
          expect(
            oldTransitions,
            `${scenario}: cancelled worker initiates no deletion`,
          ).not.toHaveBeenCalled()
          expect(workerB.calls.map((row) => row.id)).toEqual(['live-alias-debt', fixture.debt.id])
          expect(fixture.maxActive, `${scenario}: one active adapter per device`).toBe(1)
          await vi.advanceTimersByTimeAsync(10_000)
          await fixture.flushReady()
          expect(fixture.calls, `${scenario}: no continuing cleanup loop`).toHaveLength(3)
          expect(vi.getTimerCount(), `${scenario}: no residual timers`).toBe(0)
        } finally {
          pause.release('removed')
          await Promise.all(pending)
        }
      }
    }
  }

  const fixture = await setup()
  const first = fixture.pause()
  const workerA = fixture.worker()
  const workerB = fixture.worker(fixture.alias())
  const running = workerA.runOnce()
  let second: ReturnType<typeof fixture.pause> | undefined
  let third: ReturnType<typeof fixture.pause> | undefined
  let stopping: Promise<void> | undefined
  let stopped = false
  try {
    await first.entered
    await fixture.write((stores) => stores.cleanup.put({ ...fixture.debt, id: 'coalesced-debt' }))
    workerA.kick()
    workerB.kick()
    second = fixture.pause()
    first.release('removed')
    await second.entered
    third = fixture.pause()
    const oldTransitions = vi.spyOn(fixture.persistence, 'transition')
    stopping = workerA.stop().then(() => {
      stopped = true
    })
    second.release('removed')
    await fixture.flushReady()
    expect(
      workerB.calls,
      'live coalesced requester survives cancellation during its selected pass',
    ).toHaveLength(1)
    expect(stopped, 'stop joins its own call without waiting for the live alias adapter').toBe(true)
    expect(third.returned, 'live alias adapter remains paused after the old worker stops').toBe(
      false,
    )
    expect(oldTransitions, 'cancelled selected worker initiates no deletion').not.toHaveBeenCalled()
    third.release('removed')
    await running
    await stopping
    expect(await fixture.rows(), 'live alias finishes the cancelled coalesced pass').toEqual([])
    expect(workerA.calls).toHaveLength(2)
    expect(workerB.calls.map((row) => row.id)).toEqual(['coalesced-debt'])
    expect(fixture.maxActive).toBe(1)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    first.release('removed')
    second?.release('removed')
    third?.release('removed')
    await running
    await stopping
  }
})

test('cleanup aliases share device backoff parking and timer ownership', async () => {
  for (const trigger of ['runOnce', 'kick'] as const) {
    for (const response of ['retry', 'throw', 'unsupported'] as const) {
      const fixture = await setup()
      const debt = { ...fixture.debt, notAfter: Date.now() / 1000 + 120 }
      await fixture.write((stores) => stores.cleanup.put(debt))
      const workerA = fixture.worker()
      const workerB = fixture.worker(fixture.alias())
      const pause = fixture.pause()
      const running = workerA.runOnce()
      const pending: Array<Promise<void>> = [running]
      const scenario = `${trigger}/${response}`
      try {
        await pause.entered
        if (trigger === 'runOnce') pending.push(workerB.runOnce())
        else workerB.kick()
        if (response === 'throw') pause.reject(new Error('cleanup adapter rejected'))
        else pause.release(response)
        await Promise.all(pending)
        expect(
          fixture.calls,
          `${scenario}: alias preserves the first attempt at constant time`,
        ).toHaveLength(1)
        expect(vi.getTimerCount(), `${scenario}: exactly one device timer`).toBe(1)
        expect(await fixture.rows()).toEqual([debt])
        if (response === 'unsupported') {
          await vi.advanceTimersByTimeAsync(119_999)
          await fixture.flushReady()
          expect(
            fixture.calls,
            `${scenario}: unsupported remains parked before expiry`,
          ).toHaveLength(1)
          expect(await fixture.rows()).toEqual([debt])
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(await fixture.rows(), `${scenario}: expiry deletes parked debt`).toEqual([])
          expect(fixture.calls, `${scenario}: expiry invokes no adapter`).toHaveLength(1)
          expect(vi.getTimerCount()).toBe(0)
        } else {
          await vi.advanceTimersByTimeAsync(999)
          await fixture.flushReady()
          expect(fixture.calls, `${scenario}: no retry before the shared deadline`).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(
            fixture.calls,
            `${scenario}: exactly one retry at the shared deadline`,
          ).toHaveLength(2)
          expect(vi.getTimerCount()).toBe(1)
          await vi.advanceTimersByTimeAsync(1999)
          await fixture.flushReady()
          expect(fixture.calls).toHaveLength(2)
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(
            fixture.calls,
            `${scenario}: the shared attempt count doubles backoff`,
          ).toHaveLength(3)
          expect(vi.getTimerCount()).toBe(1)
        }
        expect(fixture.maxActive).toBe(1)
      } finally {
        pause.release()
        await Promise.all(pending)
        await workerA.stop()
        await workerB.stop()
      }
    }
  }
})

test('cleanup timer ownership follows live device requesters', async () => {
  for (const response of ['retry', 'unsupported'] as const) {
    for (const cancellation of ['stop', 'abort'] as const) {
      const fixture = await setup()
      const debt = { ...fixture.debt, notAfter: Date.now() / 1000 + 120 }
      await fixture.write((stores) => stores.cleanup.put(debt))
      fixture.reply(async () => response)
      const workerA = fixture.worker()
      const workerB = fixture.worker(fixture.alias())
      const workers = [workerA, workerB]
      const scenario = `${response}/${cancellation}`
      try {
        await workerA.runOnce()
        await workerB.runOnce()
        expect(fixture.calls).toHaveLength(1)
        expect(vi.getTimerCount()).toBe(1)
        if (cancellation === 'stop') await workerB.stop()
        else workerB.controller.abort()
        expect(vi.getTimerCount(), `${scenario}: timer rehomed to a live requester`).toBe(1)
        if (response === 'retry') {
          await vi.advanceTimersByTimeAsync(999)
          await fixture.flushReady()
          expect(fixture.calls).toHaveLength(1)
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(workerA.calls, `${scenario}: live owner performs the due retry`).toHaveLength(2)
          expect(workerB.calls, `${scenario}: stopped owner receives no adapter call`).toHaveLength(
            0,
          )
          expect(vi.getTimerCount()).toBe(1)
          await workerA.stop()
          expect(vi.getTimerCount(), `${scenario}: no live requester clears the timer`).toBe(0)
          const replacement = fixture.worker(fixture.alias())
          workers.push(replacement)
          await replacement.runOnce()
          expect(
            fixture.calls,
            `${scenario}: same-slot reconstruction retains backoff`,
          ).toHaveLength(2)
          expect(vi.getTimerCount()).toBe(1)
          await vi.advanceTimersByTimeAsync(1999)
          await fixture.flushReady()
          expect(fixture.calls).toHaveLength(2)
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(replacement.calls).toHaveLength(1)
          expect(fixture.calls, `${scenario}: deadline survives timer rehoming`).toHaveLength(3)
        } else {
          await vi.advanceTimersByTimeAsync(119_999)
          await fixture.flushReady()
          expect(fixture.calls).toHaveLength(1)
          expect(await fixture.rows()).toEqual([debt])
          await vi.advanceTimersByTimeAsync(1)
          await fixture.flushReady()
          expect(await fixture.rows(), `${scenario}: live owner expires parked debt`).toEqual([])
          expect(fixture.calls).toHaveLength(1)
          expect(vi.getTimerCount()).toBe(0)
        }
      } finally {
        await Promise.all(workers.map((worker) => worker.stop()))
      }
    }
  }

  const fixture = await setup()
  fixture.reply(async () => 'unsupported')
  const first = fixture.worker()
  await first.runOnce()
  await first.stop()
  expect(vi.getTimerCount(), 'last stopped owner leaves no timer').toBe(0)
  const sameSlot = fixture.worker(fixture.alias())
  await sameSlot.runOnce()
  expect(fixture.calls, 'same coordinator retains unsupported parking').toHaveLength(1)
  expect(vi.getTimerCount()).toBe(1)
  await sameSlot.stop()
  expect(vi.getTimerCount()).toBe(0)
  const restarted = fixture.worker(fixture.reconstruct())
  await restarted.runOnce()
  expect(fixture.calls, 'new coordinator may retry unsupported immediately').toHaveLength(2)
  await restarted.stop()
  expect(vi.getTimerCount()).toBe(0)
})

test('cleanup completion cannot delete a replaced row', async () => {
  const fixture = await setup()
  const worker = fixture.worker()
  const replacements: Array<Partial<HubCleanupRow>> = [
    { sourceID: 'replacement-source' },
    { ref: 'replacement-ref' },
    { kind: 'last-resort' },
    { groupID: null },
    { notAfter: fixture.debt.notAfter + 1 },
    { id: 'replacement-cleanup' },
  ]
  for (const fields of replacements) {
    await fixture.write(async (stores) => {
      for (const row of await stores.cleanup.list()) await stores.cleanup.remove(row.id)
      await stores.cleanup.put(fixture.debt)
    })
    const pause = fixture.pause()
    const running = worker.runOnce()
    try {
      await pause.entered
      const replacement = { ...fixture.debt, ...fields }
      await fixture.write(async (stores) => {
        await stores.cleanup.remove(fixture.debt.id)
        await stores.cleanup.put(replacement)
      })
      const sealed = fixture.db.snapshot()['device-cleanup']
      pause.release()
      await running
      expect(await fixture.rows(), `replacement ${Object.keys(fields)[0]} survives`).toEqual([
        replacement,
      ])
      expect(fixture.db.snapshot()['device-cleanup']).toEqual(sealed)
      fixture.reply(async () => 'removed')
      await worker.runOnce()
      expect(await fixture.rows(), 'a fresh pass can remove the replacement').toEqual([])
    } finally {
      pause.release()
      await running
    }
  }
})

test('cleanup stop cancels timers and joins started calls', async () => {
  const fixture = await setup()
  const retrying = fixture.worker()
  await retrying.runOnce()
  expect(vi.getTimerCount()).toBe(1)
  await retrying.stop()
  expect(vi.getTimerCount(), 'stop cancels the pending retry timer').toBe(0)
  await vi.advanceTimersByTimeAsync(2000)
  await fixture.flushReady()
  expect(fixture.calls, 'stop clears scheduled retries').toHaveLength(1)
  const worker = fixture.worker()
  const pause = fixture.pause()
  await fixture.write((stores) => stores.cleanup.put({ ...fixture.debt, id: 'second-row' }))
  const capability = deviceEntryCapability(fixture.persistence)
  if (capability === null) throw new Error('Missing device Read')
  const reads = vi.spyOn(capability, 'read')
  const running = worker.runOnce()
  let stopped = false
  let stopping: Promise<void> | undefined
  try {
    await pause.entered
    worker.kick()
    worker.controller.abort()
    stopping = worker.stop().then(() => {
      stopped = true
    })
    await fixture.flushReady()
    expect(stopped, 'stop joins the already-started adapter').toBe(false)
    pause.release()
    await running
    await stopping
    expect(stopped).toBe(true)
    expect(reads, 'stop cancels the pending follow-up pass').toHaveBeenCalledTimes(1)
    expect(await fixture.rows(), 'aborted completion deletes no debt').toHaveLength(2)
    expect(fixture.calls, 'abort initiates no next adapter').toHaveLength(2)
    await vi.advanceTimersByTimeAsync(120_000)
    worker.kick()
    await worker.runOnce()
    await fixture.flushReady()
    expect(fixture.calls, 'no adapter after stop').toHaveLength(2)
    expect(vi.getTimerCount(), 'stop leaves no cleanup timers').toBe(0)
  } finally {
    pause.release()
    await running
    await stopping
  }

  const abortOnly = await setup()
  const abortedWorker = abortOnly.worker()
  const abortedPause = abortOnly.pause()
  const abortedRun = abortedWorker.runOnce()
  try {
    await abortedPause.entered
    abortedWorker.controller.abort()
    abortedPause.release()
    await abortedRun
    expect(await abortOnly.rows(), 'signal abort alone prevents late deletion').toEqual([
      abortOnly.debt,
    ])
    await vi.advanceTimersByTimeAsync(120_000)
    await abortOnly.flushReady()
    expect(abortOnly.calls, 'signal abort schedules no retry').toHaveLength(1)
  } finally {
    abortedPause.release()
    await abortedRun
    await abortedWorker.stop()
  }
})

test('device network refusal precedes cleanup adapter invocation', async () => {
  for (const reason of ['declared', 'disposed', 'aborted']) {
    const fixture = await setup()
    const worker = fixture.worker()
    if (reason === 'declared')
      await fixture.write((stores) =>
        stores.restore.save({ id: 'declared-restore', stage: 'invalidate', remainingGroups: [] }),
      )
    if (reason === 'aborted') worker.controller.abort()
    else fixture.refuse(new Error(`device ${reason}`))
    await worker.runOnce()
    expect(fixture.calls, `${reason} refuses before adapter`).toHaveLength(0)
    expect(await fixture.rows()).toEqual([fixture.debt])
  }
  const live = await setup()
  live.reply(async () => 'removed')
  await live.worker().runOnce()
  expect(live.admissionCalls).toBe(1)
  expect(live.calls, 'independent live device progresses').toHaveLength(1)
  expect(await live.rows()).toEqual([])
})

test('cleanup survives source retirement and reconstruction', async () => {
  const fixture = await setup()
  const worker = fixture.worker()
  await worker.runOnce()
  await worker.stop()
  await fixture.retire()
  expect(await fixture.persistence.groups.load(fixture.seed.key.groupID)).toMatchObject({
    activeIncarnation: null,
  })
  expect(await fixture.persistence.groups.loadState(fixture.seed.key)).toMatchObject({
    deleted: true,
  })
  expect(await fixture.rows()).toEqual([fixture.debt])
  const reopened = fixture.reconstruct()
  const privateRead = vi.spyOn(reopened.groups, 'loadState')
  const groupRead = vi.spyOn(reopened.groups, 'load')
  const trustRead = vi.spyOn(reopened.groups, 'loadTrust')
  fixture.reply(async () => 'removed')
  await fixture.worker(reopened).runOnce()
  const capability = deviceEntryCapability(reopened)
  if (capability === null) throw new Error('Missing device Read')
  expect(await capability.read((stores) => stores.cleanup.list())).toEqual([])
  expect(privateRead).not.toHaveBeenCalled()
  expect(groupRead).not.toHaveBeenCalled()
  expect(trustRead).not.toHaveBeenCalled()
  expect(
    await capability.read((stores) => stores.ordinary(fixture.sourceID).receipt(fixture.debt.ref)),
  ).toEqual({ groupID: fixture.seed.key.groupID })
  expect(
    await capability.read((stores) => stores.ordinary(fixture.sourceID).list(reopened.ownerDID)),
  ).toEqual([])
})

test('cleanup adapter wait releases device ownership', async () => {
  const fixture = await setup()
  const seedB = await makeStorageSeed({ id: 'group-B', incarnation: 1, epoch: 2, mode: 'double' })
  await installSeed(fixture.persistence.groups, seedB, 'install-independent-B')
  const changeB = await nextChange(fixture.persistence.groups, 'group-B', 'independent-B')
  const pause = fixture.pause()
  const worker = fixture.worker()
  expect(fixture.hasCanonicalPackage(fixture.freshRef)).toBe(false)
  const running = worker.runOnce()
  let provisioned = false
  let committedB = false
  const pending: Array<Promise<unknown>> = [running]
  try {
    await pause.entered
    pending.push(
      fixture.provision().then(() => {
        provisioned = true
      }),
    )
    pending.push(
      fixture.persistence.groups.transition(changeB, async (stores) => {
        stores.tx.onCommit(() => {
          committedB = true
        })
      }),
    )
    await fixture.flushReady()
    expect(provisioned, 'same-device provisioning completes while cleanup adapter is paused').toBe(
      true,
    )
    expect(fixture.hasCanonicalPackage(fixture.freshRef), 'canonical package row exists').toBe(true)
    expect(pause.returned, 'adapter has not returned at the provisioning milestone').toBe(false)
    expect(committedB, 'independent group B commits during adapter wait').toBe(true)
  } finally {
    pause.release()
    await Promise.all(pending)
  }
  expect(await fixture.rows()).toEqual([])
})
