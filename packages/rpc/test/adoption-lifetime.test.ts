import { expect, test, vi } from 'vitest'

import { adoptionFixture } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

test('retries unknown observations at short delays before switching to normal backoff', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.unknownParent()
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    for (const delay of [2_000, 4_000, 8_000, 16_000, 60_000, 120_000]) {
      const count = f.notices.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(f.notices).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      await c.drained()
      expect(f.notices).toHaveLength(count + 1)
      expect(c.state()).toBe('ready')
    }
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test('uses hourly capped backoff without resetting it on lifecycle triggers', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    for (const delay of [
      60_000, 120_000, 240_000, 480_000, 960_000, 1_920_000, 3_600_000, 3_600_000,
    ]) {
      const count = f.requests.length
      await vi.advanceTimersByTimeAsync(delay - 1)
      expect(f.requests).toHaveLength(count)
      await vi.advanceTimersByTimeAsync(1)
      await c.drained()
      expect(f.requests).toHaveLength(count + 1)
    }
    await c.reconcile({ trigger: 'reconnect' })
    await c.drained()
    const count = f.requests.length
    await vi.advanceTimersByTimeAsync(60_000)
    expect(f.requests).toHaveLength(count)
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test.each(['replay', 'catchUp', 'store', 'control'] as const)(
  'drainage waits for started %s work after disposal',
  async (phase) => {
    const f = await adoptionFixture()
    const entered = deferred<void>()
    const released = deferred<void>()
    const pause = async () => {
      entered.resolve()
      await released.promise
    }
    if (phase === 'replay') f.params.replayJournal = pause
    if (phase === 'catchUp')
      f.params.catchUp = async () => {
        await pause()
        return 'complete'
      }
    if (phase === 'store')
      f.storage.port.list = async () => {
        await pause()
        return [f.record]
      }
    if (phase === 'control') {
      const control = f.chain.control
      f.chain.control = async (params) => {
        await pause()
        return control(params)
      }
    }
    const c = f.create()
    const operation = c.reconcile({ trigger: 'startup' }).catch(() => {})
    await entered.promise
    c.dispose()
    let drained = false
    const drainage = c.drained().then(() => {
      drained = true
    })
    await Promise.resolve()
    expect(drained).toBe(false)
    released.resolve()
    await operation
    await drainage
    expect(c.state()).toBe('disposed')
    if (phase === 'control') expect(f.controls).toHaveLength(1)
    expect(await f.storage.restart().list()).toEqual([f.record])
  },
)

test('checkInLane finishes before its signer barrier when a foreground operation retains the lane', async () => {
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  await f.runInLane(async () => {
    await c.checkInLane({ trigger: 'adoptedRotation' })
    expect(f.requests).toEqual([])
  })
  await c.drained()
  expect(f.requests).toHaveLength(1)
})

test('control failure reconciles a lost acknowledgement without asking for another signature', async () => {
  const f = await adoptionFixture()
  const control = f.chain.control
  f.chain.control = async (params) => {
    await control(params)
    throw new Error('lost acknowledgement')
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.requests).toHaveLength(1)
  expect(f.controls).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([])
  expect(f.errors).toHaveLength(1)
})

test('an unconfirmed successful control reply retains the duty', async () => {
  const f = await adoptionFixture()
  f.chain.control = async () => ({ adopted: true })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(f.requests).toHaveLength(1)
  expect(await f.storage.port.list()).toEqual([f.record])
})

test('malformed control replies block publication and remove automatic retries', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.chain.control = async () => JSON.parse('{}')
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(c.state()).toBe('blocked')
    expect(vi.getTimerCount()).toBe(0)
    expect(await f.storage.port.list()).toEqual([f.record])
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test('disposal removes the pending retry timer immediately', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(vi.getTimerCount()).toBe(1)
    c.dispose()
    expect(vi.getTimerCount()).toBe(0)
    await vi.advanceTimersByTimeAsync(3_600_000)
    expect(f.requests).toHaveLength(1)
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test('a fired retry waits behind write-ahead publication while an in-lane check can finish', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  const entered = deferred<void>()
  const release = deferred<void>()
  const second = {
    ...f.record,
    publishID: 'second',
    parentNodeID: f.node(7),
    childNodeID: f.node(8),
  }
  let published = false
  const info = f.chain.info
  f.chain.info = async (params) => {
    const value = await info(params)
    return {
      ...value,
      ...(value.nodes == null
        ? {}
        : {
            nodes: value.nodes.map((status) =>
              status.nodeID === second.childNodeID && !published
                ? { ...status, state: null }
                : status,
            ),
          }),
    }
  }
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    const publication = f.runInLane(async () => {
      await f.storage.port.put(second)
      entered.resolve()
      await release.promise
      await f.journal.put({
        publishID: second.publishID,
        expectedHead: null,
        epoch: 1,
        kind: 'ledger',
        tokens: [],
        bodies: [],
        commit: new Uint8Array([1]),
        journal: new Uint8Array([2]),
      })
      published = true
      await f.journal.clear({ publishID: second.publishID, outcome: 'installed' })
      await c.checkInLane({ trigger: 'adoptedRotation' })
    })
    await entered.promise
    await vi.advanceTimersByTimeAsync(60_000)
    expect(await f.storage.port.list()).toHaveLength(2)
    expect(f.requests).toHaveLength(1)
    release.resolve()
    await publication
    await c.drained()
    expect(await f.storage.port.list()).toHaveLength(2)
    expect(f.requests.some((request) => request.publishID === second.publishID)).toBe(true)
  } finally {
    release.resolve()
    c.dispose()
    vi.useRealTimers()
  }
})

test('drainage waits for a queued check to leave the lane after disposal', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const c = f.create()
  const blocker = f.runInLane(async () => {
    entered.resolve()
    await release.promise
  })
  await entered.promise
  const check = c.reconcile({ trigger: 'startup' })
  c.dispose()
  let drained = false
  const drainage = c.drained().then(() => {
    drained = true
  })
  await Promise.resolve()
  expect(drained).toBe(false)
  release.resolve()
  await blocker
  expect(await check).toEqual({ state: 'disposed', pending: 0 })
  await drainage
  expect(f.requests).toEqual([])
  expect(f.controlAttempts).toEqual([])
})

test('successful settlement removes all retry timers when no duties remain', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    expect(await f.storage.port.list()).toEqual([])
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test('a newly durable duty restarts the normal retry delay after backoff has grown', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  try {
    await c.reconcile({ trigger: 'startup' })
    await c.drained()
    await vi.advanceTimersByTimeAsync(60_000)
    await c.drained()
    await f.storage.port.put({
      ...f.record,
      publishID: 'second',
      parentNodeID: f.node(7),
      childNodeID: f.node(8),
    })
    await c.reconcile({ trigger: 'adoptedRotation' })
    await c.drained()
    const count = f.requests.length
    await vi.advanceTimersByTimeAsync(59_999)
    expect(f.requests).toHaveLength(count)
    await vi.advanceTimersByTimeAsync(1)
    await c.drained()
    expect(f.requests).toHaveLength(count + 2)
  } finally {
    c.dispose()
    vi.useRealTimers()
  }
})

test('foreground checks never await signer or their own lane barrier', async () => {
  const f = await adoptionFixture()
  const barrierEntered = deferred<void>()
  const releaseBarrier = deferred<void>()
  const signing = deferred<void>()
  const releaseSigner = deferred<null>()
  let laneCalls = 0
  let openSignerCalls = 0
  let maxOpenSignerCalls = 0
  f.params.runInLane = (work) =>
    f.runInLane(async () => {
      laneCalls++
      const result = await work()
      if (laneCalls === 1) {
        barrierEntered.resolve()
        await releaseBarrier.promise
      }
      return result
    })
  f.sign(async () => {
    openSignerCalls++
    maxOpenSignerCalls = Math.max(maxOpenSignerCalls, openSignerCalls)
    signing.resolve()
    const result = await releaseSigner.promise
    openSignerCalls--
    return result
  })
  const c = f.create()
  await f.runInLane(async () => {
    const foreground = c.checkInLane({ trigger: 'startup' })
    expect(await foreground).toEqual({ state: 'ready', pending: 1 })
    expect(f.requests).toEqual([])
  })
  await barrierEntered.promise
  expect(f.requests).toEqual([])
  releaseBarrier.resolve()
  await signing.promise
  await Promise.all(Array.from({ length: 5 }, () => c.reconcile({ trigger: 'hostRequest' })))
  expect(f.requests).toHaveLength(1)
  releaseSigner.resolve(null)
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(maxOpenSignerCalls).toBe(1)
})

test('occupied replay and catch-up callbacks suppress recursive coordinator checks', async () => {
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  let replays = 0
  let catches = 0
  f.params.replayJournal = async () => {
    replays++
    await c.checkInLane({ trigger: 'adoptedRotation' })
  }
  f.params.catchUp = async () => {
    catches++
    await c.checkInLane({ trigger: 'adoptedRotation' })
    return 'complete'
  }
  expect(await c.reconcile({ trigger: 'startup' })).toEqual({ state: 'ready', pending: 1 })
  await c.drained()
  expect(replays).toBe(1)
  expect(catches).toBe(1)
  expect(f.requests).toHaveLength(1)
})
