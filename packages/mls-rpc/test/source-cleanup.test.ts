import { defer } from '@sozai/async'
import { afterEach, expect, test, vi } from 'vitest'

import { createTeardownLedger, SourceCleanup } from '../src/registry/source-cleanup.js'

const reports = vi.hoisted(() => vi.fn())
vi.mock('@sozai/log', () => ({ getReporter: () => reports }))
afterEach(() => {
  vi.useRealTimers()
  reports.mockClear()
})

function setup(hooks: Array<() => Promise<void>> = []) {
  const dispose = vi.fn(async () => {})
  const handoff = vi.fn(async () => {})
  const stopOpening = vi.fn()
  const ledger = createTeardownLedger({
    key: { groupID: 'source-cleanup', incarnation: 1 },
    buildToken: {},
    handoff,
    stopOpening,
    hooks,
    peer: { dispose },
  })
  return { ledger, dispose, handoff, stopOpening }
}

test('a successful cleanup step is not repeated on retry and disposal joins an in-flight retry', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  const a = vi.fn(async () => {})
  const b = vi.fn(async () => {
    if (b.mock.calls.length === 1) throw new Error('Retry B')
    entered.resolve()
    await release.promise
  })
  const f = setup([a, b])
  const cleanup = new SourceCleanup()
  vi.useFakeTimers()
  cleanup.schedule(f.ledger)
  await vi.advanceTimersByTimeAsync(0)
  expect(reports).toHaveBeenCalledTimes(1)
  expect(f.dispose).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(100)
  await entered.promise
  let joined = false
  const stopping = cleanup.stop().then(() => {
    joined = true
  })
  const finishing = f.ledger.finish()
  await Promise.resolve()
  expect(joined).toBe(false)
  release.resolve()
  await Promise.all([stopping, finishing])
  expect(a).toHaveBeenCalledTimes(1)
  expect(b).toHaveBeenCalledTimes(2)
  expect(f.dispose).toHaveBeenCalledTimes(1)
  expect(f.handoff).toHaveBeenCalledTimes(1)
  expect(f.stopOpening).toHaveBeenCalledTimes(1)
  expect(f.ledger.done()).toBe(true)
})

test('cleanup retries use 100 ms doubling to 15 s without an attempt limit', async () => {
  vi.useFakeTimers()
  const hook = vi.fn(async () => {
    throw new Error('Keep failing')
  })
  const f = setup([hook])
  const cleanup = new SourceCleanup()
  cleanup.schedule(f.ledger)
  await vi.advanceTimersByTimeAsync(0)
  for (const delay of [100, 200, 400, 800, 1600, 3200, 6400, 12800, 15000, 15000]) {
    const count = hook.mock.calls.length
    await vi.advanceTimersByTimeAsync(delay - 1)
    expect(hook).toHaveBeenCalledTimes(count)
    await vi.advanceTimersByTimeAsync(1)
    expect(hook).toHaveBeenCalledTimes(count + 1)
  }
  await cleanup.stop()
  const count = reports.mock.calls.length
  await vi.advanceTimersByTimeAsync(60_000)
  expect(reports).toHaveBeenCalledTimes(count)
})

test('stopping cleanup reaches two retired ledgers and an active source despite hook failures', async () => {
  vi.useFakeTimers()
  const hooks = [0, 1, 2].map(() =>
    vi.fn(async () => {
      throw new Error('Failed hook')
    }),
  )
  const sources = hooks.map((hook) => setup([hook]))
  const cleanup = new SourceCleanup()
  for (const source of sources.slice(0, 2)) cleanup.schedule(source.ledger)
  await vi.advanceTimersByTimeAsync(0)
  await cleanup.stop()
  const results = await Promise.allSettled(sources.map((source) => source.ledger.finish()))
  expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected', 'rejected'])
  for (const source of sources) expect(source.dispose).toHaveBeenCalledTimes(1)
  const count = reports.mock.calls.length
  await vi.advanceTimersByTimeAsync(60_000)
  expect(reports).toHaveBeenCalledTimes(count)
})

test('rejecting in-flight cleanup cannot schedule retries after stop', async () => {
  vi.useFakeTimers()
  const entered = defer<void>()
  const release = defer<void>()
  const hook = vi.fn(async () => {
    entered.resolve()
    await release.promise
    throw new Error('Rejected after stop')
  })
  const f = setup([hook])
  const cleanup = new SourceCleanup()
  cleanup.schedule(f.ledger)
  await entered.promise
  const stopping = cleanup.stop()
  release.resolve()
  await stopping
  expect(hook).toHaveBeenCalledTimes(1)
  expect(reports).toHaveBeenCalledTimes(1)
  await vi.advanceTimersByTimeAsync(60_000)
  expect(hook).toHaveBeenCalledTimes(1)
  expect(reports).toHaveBeenCalledTimes(1)
})

test('skipping idle hooks preserves the promise of an already-running hook', async () => {
  const entered = defer<void>()
  const release = defer<void>()
  const hook = vi.fn(async () => {
    entered.resolve()
    await release.promise
  })
  const f = setup([hook])
  const running = f.ledger.run(hook)
  await entered.promise
  const finishing = f.ledger.finish({ hooks: false })
  try {
    expect(f.ledger.run(hook)).toBe(running)
    expect(f.ledger.done()).toBe(false)
  } finally {
    release.resolve()
    await Promise.all([running, finishing])
  }
  expect(hook).toHaveBeenCalledTimes(1)
  expect(f.ledger.done()).toBe(true)
})
