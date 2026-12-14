import { decodeHubStatement } from '@kumiai/hub-chain'
import { ControllerStaleError } from '@kumiai/hub-protocol'
import { afterEach, expect, test, vi } from 'vitest'

import { adoptionChain } from './fixtures/adoption-chain.js'
import { adoptionFixture } from './fixtures/adoption-coordinator.js'
import { deferred } from './fixtures/single-connection-host.js'

afterEach(() => vi.useRealTimers())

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
