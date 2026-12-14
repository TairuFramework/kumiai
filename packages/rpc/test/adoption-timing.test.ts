import { decodeHubStatement } from '@kumiai/hub-chain'
import { ControllerStaleError } from '@kumiai/hub-protocol'
import { afterEach, expect, test, vi } from 'vitest'

import { adoptionChain } from './fixtures/adoption-chain.js'
import { adoptionFixture } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(() => vi.useRealTimers())

test.each(['timer', 'hostRequest', 'dispose'] as const)(
  'a rejected background barrier retains duties and waits for %s',
  async (trigger) => {
    vi.useFakeTimers()
    const f = await adoptionFixture()
    const error = new Error('lane recovery failed')
    let barriers = 0
    let failing = true
    f.params.runInLane = (work) =>
      f.runInLane(async () => {
        if (failing) {
          barriers++
          await new Promise((resolve) => setTimeout(resolve, 1))
          throw error
        }
        return work()
      })
    const c = f.create()
    try {
      expect(await c.checkInLane({ trigger: 'startup' })).toEqual({
        state: 'ready',
        pending: 1,
      })
      await vi.advanceTimersByTimeAsync(10)
      expect(barriers).toBe(1)
      expect(f.errors).toEqual([error])
      expect(f.requests).toEqual([])
      expect(f.controlAttempts).toEqual([])
      expect(await f.storage.restart().list()).toEqual([f.record])
      await c.drained()
      if (trigger === 'dispose') {
        c.dispose()
        await c.drained()
        expect(vi.getTimerCount()).toBe(0)
        return
      }
      failing = false
      if (trigger === 'timer') {
        await vi.advanceTimersByTimeAsync(59_989)
        expect(f.requests).toEqual([])
        await vi.advanceTimersByTimeAsync(1)
      } else await c.reconcile({ trigger })
      await c.drained()
      expect(f.requests).toHaveLength(1)
      expect(f.controls).toHaveLength(1)
      expect(await f.storage.port.list()).toEqual([])
    } finally {
      c.dispose()
      await vi.advanceTimersByTimeAsync(1)
      await c.drained()
    }
  },
)

test('a rejected background barrier still starts a newer reconciliation pass', async () => {
  const f = await adoptionFixture()
  const entered = deferred<void>()
  const release = deferred<void>()
  const error = new Error('lane recovery failed')
  let first = true
  f.params.runInLane = (work) =>
    f.runInLane(async () => {
      if (first) {
        first = false
        entered.resolve()
        await release.promise
        expect(await c.checkInLane({ trigger: 'reconnect' })).toEqual({
          state: 'ready',
          pending: 1,
        })
        throw error
      }
      return work()
    })
  const c = f.create()
  try {
    await c.checkInLane({ trigger: 'startup' })
    await entered.promise
    release.resolve()
    await c.drained()
    expect(f.errors).toEqual([error])
    expect(f.requests).toHaveLength(1)
    expect(f.controls).toHaveLength(1)
    expect(await f.storage.port.list()).toEqual([])
  } finally {
    release.resolve()
    c.dispose()
    await c.drained()
  }
})

test('an overlapping lifecycle check preserves the timer and only its firing advances backoff', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  await vi.advanceTimersByTimeAsync(30_000)
  const entered = deferred<void>()
  const release = deferred<void>()
  f.params.replayJournal = async () => {
    entered.resolve()
    await release.promise
  }
  const check = c.reconcile({ trigger: 'reconnect' })
  await entered.promise
  expect(vi.getTimerCount()).toBe(1)
  await vi.advanceTimersByTimeAsync(30_000)
  expect(vi.getTimerCount()).toBe(0)
  release.resolve()
  await check
  await c.drained()
  const before = f.requests.length
  await vi.advanceTimersByTimeAsync(119_999)
  await c.drained()
  expect(f.requests).toHaveLength(before)
  await vi.advanceTimersByTimeAsync(1)
  await c.drained()
  expect(f.requests).toHaveLength(before + 1)
})

test('lifecycle checks without progress do not consume backoff steps', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  f.sign(async () => null)
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  for (let index = 0; index < 5; index++) {
    await c.reconcile({ trigger: 'reconnect' })
    await c.drained()
  }
  const before = f.requests.length
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(f.requests).toHaveLength(before + 1)
  await vi.advanceTimersByTimeAsync(120_000)
  await c.drained()
  expect(f.requests).toHaveLength(before + 2)
})

test('aborting a settled request does not re-arm the timer while its check is still running', async () => {
  vi.useFakeTimers()
  const { f, records } = await adoptionChain(2)
  const first = records[0]
  if (first == null) throw new Error('Missing record')
  const signing = deferred<void>()
  const signed = deferred<null>()
  f.sign(async () => {
    signing.resolve()
    return signed.promise
  })
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await signing.promise
  await vi.advanceTimersByTimeAsync(30_000)
  const entered = deferred<void>()
  const release = deferred<void>()
  const info = f.chain.info
  f.chain.info = async (params) => {
    if (params.nodes?.includes(f.node(22))) {
      entered.resolve()
      await release.promise
    }
    const result = await info(params)
    return {
      ...result,
      ...(result.nodes == null
        ? {}
        : {
            nodes: result.nodes.map((node) =>
              node.nodeID === first.parentNodeID ? { ...node, state: 'dead' as const } : node,
            ),
          }),
    }
  }
  const check = c.reconcile({ trigger: 'reconnect' })
  await entered.promise
  try {
    await vi.advanceTimersByTimeAsync(30_000)
    expect(vi.getTimerCount()).toBe(0)
  } finally {
    c.dispose()
    signed.resolve(null)
    release.resolve()
    expect((await check).state).toBe('disposed')
    await c.drained()
  }
})

test('a typed stale controller refusal waits for the timer and signs the fresh sequence', async () => {
  vi.useFakeTimers()
  const f = await adoptionFixture()
  const control = f.chain.control
  let stale = true
  f.chain.control = async (params) => {
    if (stale) {
      stale = false
      f.advanceSequence()
      throw new ControllerStaleError('stale controller')
    }
    return control(params)
  }
  const c = f.create()
  await c.reconcile({ trigger: 'startup' })
  await c.drained()
  expect(c.state()).toBe('ready')
  expect(f.errors).toHaveLength(1)
  expect(f.errors[0]).toBeInstanceOf(ControllerStaleError)
  expect(f.requests).toHaveLength(1)
  expect(f.controls).toHaveLength(0)
  await vi.advanceTimersByTimeAsync(60_000)
  await c.drained()
  expect(f.requests).toHaveLength(2)
  expect(f.controls).toHaveLength(1)
  const request = f.requests[1]
  if (request == null) throw new Error('Missing fresh request')
  expect(decodeHubStatement(request.statement)).toMatchObject({
    kind: 'controllerAdoption',
    seq: 2,
  })
  expect(await f.storage.port.list()).toEqual([])
})
