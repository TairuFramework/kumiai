import { afterEach, expect, test, vi } from 'vitest'

import { HubUnavailableError } from '../src/errors.js'
import { withTimeout } from '../src/timeout.js'

afterEach(() => vi.useRealTimers())

test('timeouts build the error when the deadline fires using the latest cause', async () => {
  vi.useFakeTimers()
  let cause = new Error('initial')
  const error = vi.fn(() => new HubUnavailableError('hub', { cause }))
  const pending = withTimeout({ work: new Promise<never>(() => {}), delay: 100, error })
  const result = pending.catch((reason: unknown) => reason)
  expect(error).not.toHaveBeenCalled()
  cause = new Error('latest')
  vi.advanceTimersByTime(100)
  expect(error).toHaveBeenCalledOnce()
  expect(await result).toMatchObject({ name: 'HubUnavailableError', cause })
  expect(vi.getTimerCount()).toBe(0)
})

test('aborting a wait preserves the abort reason and clears the deadline', async () => {
  vi.useFakeTimers()
  const controller = new AbortController()
  const error = vi.fn(() => new Error('timeout'))
  const pending = withTimeout({
    work: new Promise<never>(() => {}),
    delay: 100,
    signal: controller.signal,
    error,
  })
  const reason = new Error('cancelled')
  const result = expect(pending).rejects.toBe(reason)
  controller.abort(reason)
  await result
  expect(vi.getTimerCount()).toBe(0)
  expect(error).not.toHaveBeenCalled()
})

test('an already aborted signal wins over work that has resolved before the timeout race', async () => {
  vi.useFakeTimers()
  const reason = new Error('cancelled')
  await expect(
    withTimeout({
      work: Promise.resolve('ready'),
      delay: 100,
      signal: AbortSignal.abort(reason),
      error: () => new Error('timeout'),
    }),
  ).rejects.toBe(reason)
  expect(vi.getTimerCount()).toBe(0)
})

test('completed work clears the deadline without constructing a timeout error', async () => {
  vi.useFakeTimers()
  const error = vi.fn(() => new Error('timeout'))
  await expect(withTimeout({ work: Promise.resolve('ready'), delay: 100, error })).resolves.toBe(
    'ready',
  )
  expect(vi.getTimerCount()).toBe(0)
  expect(error).not.toHaveBeenCalled()
})
