import { afterEach, expect, test, vi } from 'vitest'

import type { CoverageToken } from '../src/admission.js'
import type { DrainOperationHandle } from '../src/drain-operation.js'
import { createOperationLeases } from '../src/drain-operation-leases.js'

const handle: DrainOperationHandle = {
  selection: {
    key: { groupID: 'leases', incarnation: 1 },
    lifecycleGeneration: 1,
    transition: 'A',
  },
  generation: 1,
}
function token(): CoverageToken {
  return {
    ...handle.selection,
    basis: 'coverage',
    version: 0,
    observationHealth: 0,
    durable: { writeVersion: 0, retainedIngress: 0 },
  }
}
function fixture(owner = handle) {
  let active = true
  let holds = 0
  const counts: Array<number> = []
  const release = vi.fn()
  const hold = vi.fn(() => {
    counts.push(++holds)
    let released = false
    return () => {
      if (released) throw new Error('Physical lease released twice')
      released = true
      counts.push(--holds)
      release()
    }
  })
  const leases = createOperationLeases({
    handle: owner,
    active: (candidate) => active && candidate === owner,
    hold,
  })
  return {
    leases,
    hold,
    counts,
    release,
    holds: () => holds,
    retire: () => {
      active = false
    },
  }
}
afterEach(() => {
  vi.restoreAllMocks()
  vi.useRealTimers()
})

test('transfers suppression only after acquiring the token hold and publishes immutable state', () => {
  const f = fixture()
  expect(f.leases.refuse(null)).toBe('protected')
  const next = token()
  const state = f.leases.acquireToken(next)
  expect(state).toEqual({ retrySuppressed: true, refused: false })
  expect(Object.isFrozen(state)).toBe(true)
  expect(f.counts).toEqual([1, 2, 1])
  expect(f.leases.tokenState(next)).toEqual(state)
  expect(f.leases.refuse(next)).toBe('yielded')
  expect(state).toEqual({ retrySuppressed: true, refused: false })
  expect(f.leases.tokenState(next)).toEqual({ retrySuppressed: true, refused: true })
  expect(f.leases.refuse(next)).toBe('ignored')
  f.leases.settleToken(next)
  f.leases.settleToken(next)
  f.leases.close()
  expect(f.holds()).toBe(0)
})

test('deduplicates a token refusal without extending or releasing its protected retry', () => {
  const f = fixture()
  const next = token()
  expect(f.leases.acquireToken(next)).toEqual({ retrySuppressed: false, refused: false })
  expect(f.leases.refuse(next)).toBe('protected')
  expect(f.leases.refuse(next)).toBe('ignored')
  expect(f.holds()).toBe(2)
  expect(f.leases.tokenState(next)?.refused).toBe(true)
  f.leases.settleToken(next)
  expect(f.leases.tokenState(next)).toBeNull()
  expect(f.leases.refuse(next)).toBe('ignored')
  f.leases.close()
  expect(f.holds()).toBe(0)
})

test('a second host refusal yields instead of extending continuous suppression', () => {
  const f = fixture()
  expect(f.leases.refuse(null)).toBe('protected')
  expect(f.leases.refuse(null)).toBe('yielded')
  expect(f.holds()).toBe(0)
  expect(f.leases.refuse(null)).toBe('protected')
  f.leases.close()
})

test('coverage-ready installs one bounded backstop even without a returning caller', async () => {
  vi.useFakeTimers()
  const f = fixture()
  f.leases.refuse(null)
  f.leases.coverageReady(100)
  await vi.advanceTimersByTimeAsync(99)
  f.leases.coverageReady(100)
  expect(vi.getTimerCount()).toBe(1)
  expect(f.holds()).toBe(1)
  await vi.advanceTimersByTimeAsync(1)
  expect(f.holds()).toBe(0)
  expect(f.release).toHaveBeenCalledTimes(1)
})

test('a queued old timer cannot release a replacement retry lease', async () => {
  vi.useFakeTimers()
  const timeout = vi.spyOn(globalThis, 'setTimeout')
  const f = fixture()
  f.leases.refuse(null)
  f.leases.coverageReady(100)
  const callback = timeout.mock.calls.at(-1)?.[0]
  if (typeof callback !== 'function') throw new Error('Missing backstop callback')
  const next = token()
  f.leases.acquireToken(next)
  f.leases.refuse(next)
  f.leases.settleToken(next)
  f.leases.refuse(null)
  callback()
  expect(f.holds()).toBe(1)
  f.leases.coverageReady(200)
  await vi.advanceTimersByTimeAsync(200)
  expect(f.holds()).toBe(0)
})

test.each(['close', 'retire'] as const)('%s blocks later acquisition and refusal', (exit) => {
  const f = fixture()
  const next = token()
  f.leases.acquireToken(next)
  f.leases.refuse(next)
  if (exit === 'retire') f.retire()
  f.leases.close()
  f.leases.close()
  expect(f.holds()).toBe(0)
  expect(f.leases.tokenState(next)).toBeNull()
  expect(f.leases.refuse(next)).toBe('ignored')
  expect(f.leases.refuse(null)).toBe('ignored')
  expect(() => f.leases.acquireToken(token())).toThrow('App drain selection was superseded')
  expect(f.holds()).toBe(0)
})

test('independent operation leases cannot release or invalidate another handle', async () => {
  vi.useFakeTimers()
  const a = fixture()
  const b = fixture({ ...handle, generation: 2 })
  const next = token()
  a.leases.acquireToken(next)
  a.leases.refuse(next)
  b.leases.refuse(null)
  a.leases.coverageReady(100)
  b.leases.coverageReady(200)
  await vi.advanceTimersByTimeAsync(100)
  a.leases.close()
  expect(a.holds()).toBe(0)
  expect(b.holds()).toBe(1)
  await vi.advanceTimersByTimeAsync(100)
  expect(b.holds()).toBe(0)
})

test('an immediate coverage bound releases an already armed retry backstop', () => {
  vi.useFakeTimers()
  const f = fixture()
  f.leases.refuse(null)
  f.leases.coverageReady(100)
  f.leases.coverageReady(0)
  expect(f.holds()).toBe(0)
  expect(vi.getTimerCount()).toBe(0)
})

test('a failed physical retry hold leaves the token eligible for another refusal', () => {
  const f = fixture()
  const next = token()
  f.leases.acquireToken(next)
  const failure = new Error('Checkpoint hold failed')
  f.hold.mockImplementationOnce(() => {
    throw failure
  })
  expect(() => f.leases.refuse(next)).toThrow(failure)
  expect(f.leases.tokenState(next)).toEqual({ retrySuppressed: false, refused: false })
  expect(f.holds()).toBe(1)
  expect(f.leases.refuse(next)).toBe('protected')
  expect(f.leases.tokenState(next)?.refused).toBe(true)
  expect(f.holds()).toBe(2)
  f.leases.settleToken(next)
  f.leases.close()
  expect(f.holds()).toBe(0)
})
